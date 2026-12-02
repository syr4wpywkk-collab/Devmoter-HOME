import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawnSync } from "node:child_process";
import { Readable } from "node:stream";
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildBubblewrapCommand
} from "../server/advanced-features.mjs";

import {
  buildRemoteBrowserSandbox
} from "../server/browser-session.mjs";

import {
  BROWSER_AGENT_PATH,
  createBrowserAgentTokens,
  createBrowserAgentLauncher,
  handleBrowserAgentRequest
} from "../server/browser-agent.mjs";

import {
  bindBrowserViewer,
  createBrowserSocketTickets
} from "../server/browser-websocket.mjs";

const sandboxEnv = {
  PATH: process.env.PATH || "/usr/bin:/bin",
  DEVMOTER_SANDBOX: "required"
};

function fakeSandboxProbe(command) {
  return command === "bwrap"
    ? { status: 0, stdout: "bubblewrap 0.10.0" }
    : { status: 127, stdout: "" };
}

function makeSandbox(options = {}) {
  return buildRemoteBrowserSandbox({
    projectPath: "/tmp/devmoter-regression-project",
    profileDir: "/tmp/devmoter-regression-profile",
    relaySocket: "/tmp/devmoter-regression-relay/s",
    binary: "/usr/bin/chromium",
    browserArgs: [],
    policy: {
      host: "127.0.0.1",
      port: 3000
    },
    env: sandboxEnv,
    spawnSyncImpl: fakeSandboxProbe,
    ...options
  });
}

function mountEntries(args) {
  const mounts = [];
  const boundary = args.indexOf("--");

  assert.ok(boundary >= 0, "missing command boundary");

  for (let i = 0; i < boundary; i += 1) {
    const mode = args[i];

    if (
      mode === "--bind" ||
      mode === "--ro-bind" ||
      mode === "--ro-bind-try"
    ) {
      mounts.push({
        mode,
        source: args[i + 1],
        destination: args[i + 2]
      });
      i += 2;
    }
  }

  return mounts;
}

function isInside(path, parent) {
  return path === parent || path.startsWith(parent + "/");
}

function issueAgent({
  capabilities = ["browser.read", "browser.act"],
  deviceId = "device-a",
  now = Date.now
} = {}) {
  const tokens = createBrowserAgentTokens({ now });

  const issued = tokens.issue({
    projectId: "project-a",
    deviceId,
    capabilities
  });

  return {
    tokens,
    ...issued
  };
}

function makeSession() {
  return {
    id: "session-a",
    projectId: "project-a",
    active: true,
    driver: {
      holder: "agent",
      generation: 1
    }
  };
}

function makeManager(overrides = {}) {
  const session = makeSession();

  return {
    status() {
      return {
        session,
        otherDeviceSession: false
      };
    },

    get() {
      return session;
    },

    async act() {
      throw new Error("Unexpected browser action");
    },

    ...overrides
  };
}

async function callAgent({
  token,
  path = "/actions",
  payload = {},
  body = null,
  method = "POST",
  ...dependencies
}) {
  const req = Readable.from(
    body || [Buffer.from(JSON.stringify(payload))]
  );

  req.method = method;
  req.headers = {
    host: "127.0.0.1:8788",
    authorization: "Bearer " + token
  };

  req.socket = {
    remoteAddress: "127.0.0.1"
  };

  let status;
  let headers;
  let response;

  const res = {
    writeHead(code, values) {
      assert.equal(status, undefined, "response written twice");
      status = code;
      headers = values;
    },

    end(value) {
      response = JSON.parse(String(value));
    }
  };

  const handled = await handleBrowserAgentRequest(
    req,
    res,
    new URL(
      BROWSER_AGENT_PATH + path,
      "http://127.0.0.1:8788"
    ),
    dependencies
  );

  assert.equal(handled, true);

  return {
    status,
    headers,
    body: response
  };
}

function makeSocket() {
  const socket = new EventEmitter();

  socket.OPEN = 1;
  socket.readyState = socket.OPEN;
  socket.sent = [];
  socket.closed = [];
  socket.terminated = 0;

  socket.send = value => {
    socket.sent.push(value);
  };

  socket.close = (code, reason) => {
    socket.closed.push([code, reason]);
    socket.readyState = 3;
    socket.emit("close");
  };

  socket.terminate = () => {
    socket.terminated += 1;
    socket.readyState = 3;
  };

  return socket;
}

// #162: remote Chromium must not receive a writable project mount.

test("#162 remote browser mount table excludes the project", () => {
  const sandbox = makeSandbox();
  const mounts = mountEntries(sandbox.args);
  const project = "/tmp/devmoter-regression-project";

  assert.equal(sandbox.sandboxed, true);
  assert.equal(sandbox.command, "bwrap");

  for (const mount of mounts) {
    if (mount.mode !== "--bind") continue;

    assert.equal(
      isInside(project, mount.source),
      false,
      "a writable mount exposes the project through an ancestor"
    );

    assert.equal(
      isInside(mount.source, project),
      false,
      "a writable mount exposes a project descendant"
    );
  }

  assert.ok(mounts.some(mount =>
    mount.mode === "--bind" &&
    mount.source === "/tmp/devmoter-regression-profile"
  ));

  assert.ok(mounts.some(mount =>
    mount.mode === "--bind" &&
    mount.source === "/tmp/devmoter-regression-relay"
  ));

  assert.ok(sandbox.args.includes("--unshare-net"));
  assert.ok(sandbox.args.includes("--unshare-pid"));
});

test("#162 browser sandbox fails closed if bubblewrap is missing", () => {
  assert.throws(() => makeSandbox({
    spawnSyncImpl: () => ({
      status: 127,
      stdout: ""
    })
  }), /sandbox|bubblewrap/i);
});

test("#162 browser sandbox fails closed if sandboxing is disabled", () => {
  assert.throws(() => makeSandbox({
    env: {
      ...sandboxEnv,
      DEVMOTER_SANDBOX: "off"
    }
  }), /sandbox/i);
});

test("#162 generic agent mounts retain their existing read-write behavior", () => {
  const projectPath = "/tmp/devmoter-agent-project";

  const sandbox = buildBubblewrapCommand({
    projectPath,
    command: "/bin/true",
    env: sandboxEnv,
    spawn: fakeSandboxProbe
  });

  assert.ok(mountEntries(sandbox.args).some(mount =>
    mount.mode === "--bind" &&
    mount.source === projectPath &&
    mount.destination === projectPath
  ));
});

test("#162 actual bubblewrap denies project reads and writes", async t => {
  if (process.platform !== "linux") {
    t.skip("Linux bubblewrap is required");
    return;
  }

  const version = spawnSync("bwrap", ["--version"], {
    encoding: "utf8",
    timeout: 3000,
    env: sandboxEnv
  });

  if (version.status !== 0) {
    t.skip("bubblewrap is unavailable");
    return;
  }

  const root = await mkdtemp(
    join("/tmp", "devmoter-browser-isolation-")
  );

  t.after(() => rm(root, {
    recursive: true,
    force: true
  }));

  const project = join(root, "project");
  const profile = join(root, "profile");
  const relay = join(root, "relay");

  await Promise.all([
    mkdir(project, { mode: 0o700 }),
    mkdir(profile, { mode: 0o700 }),
    mkdir(relay, { mode: 0o700 })
  ]);

  const marker = join(project, "marker.txt");
  const original = "TEST_PROJECT_MARKER";

  await writeFile(marker, original, {
    mode: 0o600
  });

  // A minimal independent preflight detects hosts which have bwrap
  // installed but prohibit the namespaces it requires.
  const preflight = buildBubblewrapCommand({
    projectPath: project,
    projectMount: "none",
    command: "/bin/true",
    args: [],
    allowNetwork: false,
    unsharePid: true,
    failClosed: true,
    env: sandboxEnv
  });

  const probe = spawnSync(
    preflight.command,
    preflight.args,
    {
      encoding: "utf8",
      timeout: 5000,
      env: sandboxEnv
    }
  );

  if (probe.status !== 0) {
    t.skip("Host cannot start the required bubblewrap namespaces");
    return;
  }

  // Use the production remote-browser mount builder. Replace only its
  // executable payload with a local filesystem-checking shell command.
  const sandbox = makeSandbox({
    projectPath: project,
    profileDir: profile,
    relaySocket: join(relay, "s"),
    binary: "/bin/true",
    spawnSyncImpl: spawnSync
  });

  const boundary = sandbox.args.indexOf("--");

  assert.ok(boundary >= 0);

  const script = [
    'set -eu',
    'project="$1"',
    'profile="$2"',
    'test ! -r "$project/marker.txt" || exit 21',
    'if (printf altered > "$project/marker.txt") 2>/dev/null; then exit 22; fi',
    'if (printf created > "$project/new.txt") 2>/dev/null; then exit 23; fi',
    'printf permitted > "$profile/probe.txt"'
  ].join("\n");

  const result = spawnSync(
    sandbox.command,
    [
      ...sandbox.args.slice(0, boundary),
      "--",
      "/bin/sh",
      "-c",
      script,
      "filesystem-isolation-test",
      project,
      profile
    ],
    {
      encoding: "utf8",
      timeout: 10000,
      env: sandboxEnv
    }
  );

  assert.equal(
    result.status,
    0,
    "remote browser filesystem isolation probe failed"
  );

  assert.equal(
    await readFile(marker, "utf8"),
    original
  );

  await assert.rejects(
    readFile(join(project, "new.txt"), "utf8"),
    error => error.code === "ENOENT"
  );

  assert.equal(
    await readFile(join(profile, "probe.txt"), "utf8"),
    "permitted"
  );
});

// #163: device and token revocation must invalidate pending admission.

test("#163 revoking a device invalidates its unused socket tickets", () => {
  const tickets = createBrowserSocketTickets();
  const origin = "http://127.0.0.1:8788";

  const a = tickets.issue({
    sessionId: "session-a",
    deviceId: "device-a",
    generation: 1,
    origin
  });

  const b = tickets.issue({
    sessionId: "session-b",
    deviceId: "device-b",
    generation: 1,
    origin
  });

  tickets.revokeDevice("device-a");

  assert.equal(tickets.consume(a.ticket, {
    sessionId: "session-a",
    origin
  }), null);

  assert.equal(tickets.consume(b.ticket, {
    sessionId: "session-b",
    origin
  }).deviceId, "device-b");
});

test("#163 device revocation removes only that device's agent tokens", () => {
  const tokens = createBrowserAgentTokens();

  const a = tokens.issue({
    projectId: "project-a",
    capabilities: ["browser.read"],
    deviceId: "device-a"
  });

  const b = tokens.issue({
    projectId: "project-a",
    capabilities: ["browser.read"],
    deviceId: "device-b"
  });

  assert.equal(tokens.revokeDevice("device-a"), 1);
  assert.equal(tokens.verify(a.token), null);
  assert.ok(tokens.verify(b.token));
});

test("#163 agent token revoked during body reception cannot execute", async () => {
  const grant = issueAgent();
  let calls = 0;

  async function* body() {
    yield Buffer.from('{"action":');
    grant.tokens.revoke(grant.record.id);
    yield Buffer.from('{"type":"dom"}}');
  }

  const response = await callAgent({
    token: grant.token,
    tokens: grant.tokens,
    body: body(),
    manager: makeManager({
      async act() {
        calls += 1;
        return { ok: true };
      }
    })
  });

  assert.equal(response.status, 401);
  assert.equal(response.body.code, "agent_token_invalid");
  assert.equal(calls, 0);
});

test("#163 changed policy blocks the next action checkpoint", async () => {
  const grant = issueAgent();
  let policy = "allow";
  let completedCommands = 0;

  const response = await callAgent({
    token: grant.token,
    tokens: grant.tokens,
    payload: {
      action: {
        type: "click",
        x: 10,
        y: 10
      }
    },

    decide: () => ({
      matched: true,
      ruleId: "browser-policy",
      decision: policy
    }),

    manager: makeManager({
      async act(_id, _action, options) {
        assert.equal(options.authorize(), true);
        completedCommands += 1;

        await Promise.resolve();

        policy = "deny";

        // The production manager checks this callback before each
        // subsequent CDP command.
        options.authorize();

        completedCommands += 1;

        return { ok: true };
      }
    })
  });

  assert.equal(response.status, 403);
  assert.equal(response.body.code, "policy_denied");
  assert.equal(completedCommands, 1);
});

test("#163 policy changes to ask or invalid fail closed", async () => {
  for (const [newPolicy, expectedCode] of [
    ["ask", "approval_unavailable"],
    ["unrecognized", "policy_invalid"]
  ]) {
    const grant = issueAgent();
    let policy = "allow";
    let completedCommands = 0;

    const response = await callAgent({
      token: grant.token,
      tokens: grant.tokens,
      payload: {
        action: { type: "dom" }
      },

      decide: () => ({
        matched: true,
        ruleId: "browser-policy",
        decision: policy
      }),

      manager: makeManager({
        async act(_id, _action, options) {
          assert.equal(options.authorize(), true);
          completedCommands += 1;

          await Promise.resolve();

          policy = newPolicy;

          options.authorize();
          completedCommands += 1;

          return {
            ok: true,
            content: "TEST_PRIVATE_PAGE"
          };
        }
      })
    });

    assert.equal(response.status, 403);
    assert.equal(response.body.code, expectedCode);
    assert.equal(completedCommands, 1);
    assert.equal(response.body.content, undefined);
  }
});

test("#163 policy evaluator errors during an action fail closed", async () => {
  const grant = issueAgent();
  let unavailable = false;

  const response = await callAgent({
    token: grant.token,
    tokens: grant.tokens,
    payload: {
      action: { type: "dom" }
    },

    decide() {
      if (unavailable) {
        throw new Error("TEST_POLICY_BACKEND_FAILURE");
      }
      return { decision: "allow" };
    },

    manager: makeManager({
      async act(_id, _action, options) {
        assert.equal(options.authorize(), true);

        await Promise.resolve();

        unavailable = true;
        options.authorize();

        return {
          ok: true,
          content: "TEST_PRIVATE_PAGE"
        };
      }
    })
  });

  assert.equal(response.status, 403);
  assert.equal(response.body.code, "policy_error");
  assert.equal(response.body.content, undefined);

  assert.equal(
    JSON.stringify(response.body).includes("TEST_POLICY_BACKEND_FAILURE"),
    false
  );
});

test("#163 revoked or expired token cannot receive a completed read", async () => {
  for (const mode of ["revoke", "expire", "device"]) {
    let now = 1000000;

    const grant = issueAgent({
      now: () => now
    });

    const response = await callAgent({
      token: grant.token,
      tokens: grant.tokens,
      payload: {
        action: { type: "dom" }
      },

      // AC-1: the read needs an explicit allow rule; this test is about the
      // token-revocation boundary, not about policy defaults.
      decide: () => ({ decision: "allow", matched: true, ruleId: "fixture" }),

      manager: makeManager({
        async act(_id, _action, options) {
          assert.equal(options.authorize(), true);

          await Promise.resolve();

          if (mode === "revoke") {
            grant.tokens.revoke(grant.record.id);
          } else if (mode === "expire") {
            now = grant.record.expiresAt;
          } else {
            grant.tokens.revokeDevice("device-a");
          }

          // Deliberately omit a final manager-side guard here.
          // The HTTP response boundary must independently re-check.
          return {
            ok: true,
            content: "TEST_PRIVATE_PAGE",
            data: Buffer.from("TEST_PRIVATE_SCREENSHOT")
          };
        }
      })
    });

    assert.equal(response.status, 401);
    assert.equal(response.body.code, "agent_token_invalid");
    assert.equal(response.body.content, undefined);
    assert.equal(response.body.data, undefined);

    assert.equal(
      JSON.stringify(response.body).includes("TEST_PRIVATE"),
      false
    );
  }
});

test("#163 policy denial at response boundary prevents screenshot release", async () => {
  const grant = issueAgent();
  let policy = "allow";

  const response = await callAgent({
    token: grant.token,
    tokens: grant.tokens,
    payload: {
      action: { type: "screenshot" }
    },

    decide: () => ({
      decision: policy
    }),

    manager: makeManager({
      async act(_id, _action, options) {
        assert.equal(options.authorize(), true);

        await Promise.resolve();

        policy = "deny";

        return {
          ok: true,
          mime: "image/png",
          data: Buffer.from("TEST_PRIVATE_SCREENSHOT")
        };
      }
    })
  });

  assert.equal(response.status, 403);
  assert.equal(response.body.code, "policy_denied");
  assert.equal(response.body.data, undefined);
});

test("#163 unchanged authorization still permits normal reads", async () => {
  const grant = issueAgent({
    capabilities: ["browser.read"]
  });

  const response = await callAgent({
    token: grant.token,
    tokens: grant.tokens,
    payload: {
      action: { type: "dom" }
    },

    decide: () => ({
      decision: "allow"
    }),

    manager: makeManager({
      async act(_id, _action, options) {
        assert.equal(options.authorize(), true);

        return {
          ok: true,
          kind: "dom",
          trust: "untrusted-page-content",
          content: "TEST_ALLOWED_PAGE"
        };
      }
    })
  });

  assert.equal(response.status, 200);
  assert.equal(response.body.content, "TEST_ALLOWED_PAGE");
  assert.equal(response.body.trust, "untrusted-page-content");
});

test("#163 policy changes during browser startup stop the new session", async () => {
  const grant = issueAgent();
  const stopped = [];
  let policy = "allow";

  const response = await callAgent({
    token: grant.token,
    tokens: grant.tokens,
    path: "/open",

    decide: () => ({
      decision: policy
    }),

    manager: makeManager({
      status() {
        return {
          session: null,
          otherDeviceSession: false
        };
      },

      async start() {
        await Promise.resolve();
        policy = "deny";

        return {
          session: makeSession()
        };
      },

      async stop(id, reason, owner) {
        stopped.push({
          id,
          reason,
          deviceId: owner.deviceId
        });

        return { ok: true };
      }
    })
  });

  assert.equal(response.status, 403);
  assert.equal(response.body.code, "policy_denied");
  assert.equal(response.body.session, undefined);

  assert.deepEqual(stopped, [{
    id: "session-a",
    reason: "policy_changed",
    deviceId: "device-a"
  }]);
});

test("#163 a token revoked after writing is not returned to an Agent Run", async t => {
  const stateDir = await mkdtemp(
    join(tmpdir(), "devmoter-agent-token-regression-")
  );

  t.after(() => rm(stateDir, {
    recursive: true,
    force: true
  }));

  const tokens = createBrowserAgentTokens();

  let issuedId = null;
  let verifications = 0;

  // Inject deterministic revocation at the second verify checkpoint,
  // which occurs after writeFile and before returning MCP config.
  const wrappedTokens = {
    ...tokens,

    issue(options) {
      const issued = tokens.issue(options);
      issuedId = issued.record.id;
      return issued;
    },

    verify(token) {
      verifications += 1;

      if (verifications === 2) {
        tokens.revoke(issuedId);
      }

      return tokens.verify(token);
    }
  };

  const launcher = createBrowserAgentLauncher({
    tokens: wrappedTokens,
    stateDir,
    baseUrl: "http://127.0.0.1:8788",
    cliPath: "/test/devmoter.mjs"
  });

  const result = await launcher.forRun({
    runId: "run-a",
    projectId: "project-a",
    access: "read",
    deviceId: "device-a"
  });

  assert.equal(result, null);
  assert.equal(tokens.size, 0);

  assert.deepEqual(
    await readdir(join(stateDir, "browser-agent-tokens")),
    []
  );
});

// #164: attach errors must not leave a socket without error handling.

test("#164 error and close listeners exist before viewer attachment", () => {
  const socket = makeSocket();

  const handle = bindBrowserViewer(
    socket,
    {
      attachViewer() {
        assert.ok(socket.listenerCount("error") >= 1);
        assert.ok(socket.listenerCount("close") >= 1);

        throw Object.assign(
          new Error("TEST_ATTACH_FAILURE"),
          { code: "viewer_limit" }
        );
      }
    },
    {
      sessionId: "session-a",
      deviceId: "device-a"
    }
  );

  assert.equal(handle, null);
  assert.deepEqual(socket.closed, [[4003, "viewer_limit"]]);

  assert.doesNotThrow(() => {
    socket.emit("error", new Error("TEST_SOCKET_RESET"));
  });

  assert.equal(socket.terminated, 1);
});

test("#164 socket error remains handled even when close throws", () => {
  const socket = makeSocket();

  socket.close = () => {
    throw new Error("TEST_CLOSE_FAILURE");
  };

  const handle = bindBrowserViewer(
    socket,
    {
      attachViewer() {
        throw new Error("TEST_ATTACH_FAILURE");
      }
    },
    {
      sessionId: "session-a",
      deviceId: "device-a"
    }
  );

  assert.equal(handle, null);

  assert.doesNotThrow(() => {
    socket.emit("error", new Error("TEST_SOCKET_RESET"));
  });

  assert.equal(socket.terminated, 1);
  assert.equal(socket.listenerCount("message"), 0);
});

test("#164 successful attachment is detached after a socket error", () => {
  const socket = makeSocket();
  let attached = true;

  const handle = bindBrowserViewer(
    socket,
    {
      attachViewer() {
        return {
          ack() {},

          detach() {
            attached = false;
          }
        };
      }
    },
    {
      sessionId: "session-a",
      deviceId: "device-a"
    }
  );

  assert.ok(handle);
  assert.equal(attached, true);

  socket.emit("error", new Error("TEST_SOCKET_RESET"));

  assert.equal(attached, false);
  assert.equal(socket.terminated, 1);

  assert.doesNotThrow(() => {
    socket.emit("close");
  });
});
