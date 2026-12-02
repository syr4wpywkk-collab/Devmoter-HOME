import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough, Readable } from "node:stream";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";

import {
  createBrowserAgentTokens,
  decideBrowserAction,
  handleBrowserAgentRequest
} from "../server/browser-agent.mjs";

import {
  createBrowserSessionManager
} from "../server/browser-session.mjs";

import {
  createPolicyEngine
} from "../server/workspace-control.mjs";

import {
  createAdvancedApi
} from "../server/advanced-api.mjs";

const PROJECT_ID = "p1";
const DEVICE_ID = "device-test";

const DEVICE = Object.freeze({
  deviceId: DEVICE_ID
});

const RECORD = Object.freeze({
  capabilities: Object.freeze([
    "browser.read",
    "browser.act"
  ])
});

function deferred() {
  let resolve;
  let reject;

  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });

  return {
    promise,
    resolve,
    reject
  };
}

function gateOn(predicate) {
  const reached = deferred();
  const released = deferred();

  let enabled = true;

  return {
    reached: reached.promise,

    release() {
      released.resolve();
    },

    gate(message) {
      if (!enabled || !predicate(message)) {
        return null;
      }

      enabled = false;
      reached.resolve(message);

      return released.promise;
    }
  };
}

function hasCode(code) {
  return error => error?.code === code;
}

function policyDecision(policy, type = "click") {
  return decideBrowserAction({
    record: RECORD,
    type,
    decide: () => policy
  });
}

function preview({
  port = 3000,
  token = "test-preview-token",
  listener = "socket:3000"
} = {}) {
  return {
    projectId: PROJECT_ID,
    host: "127.0.0.1",
    port,
    token,
    listener
  };
}

function probe(command) {
  if (command === "chromium") {
    return {
      status: 0,
      stdout: "Chromium 140.0"
    };
  }

  if (command === "bwrap") {
    return {
      status: 0,
      stdout: "bubblewrap 0.10.0"
    };
  }

  return {
    status: 127,
    stdout: ""
  };
}

function fakeChrome({ gate } = {}) {
  const writable = new PassThrough();
  const readable = new PassThrough();

  const child = new EventEmitter();

  child.stdio = [
    null,
    null,
    null,
    writable,
    readable
  ];

  child.calls = [];
  child.killed = false;

  child.kill = () => {
    if (child.killed) return true;

    child.killed = true;
    readable.end();

    queueMicrotask(() => {
      child.emit("exit", 0);
    });

    return true;
  };

  const results = {
    "Target.createTarget": {
      targetId: "target-test"
    },

    "Target.getTargets": {
      targetInfos: [{
        targetId: "target-test",
        type: "page",
        url: "about:blank"
      }]
    },

    "Target.attachToTarget": {
      sessionId: "cdp-test"
    },

    "Page.navigate": {
      frameId: "frame-test"
    },

    "Page.getLayoutMetrics": {
      cssVisualViewport: {
        scale: 1
      }
    },

    "DOM.getDocument": {
      root: {
        nodeId: 1
      }
    },

    "DOM.querySelector": {
      nodeId: 2
    },

    "DOM.getBoxModel": {
      model: {
        content: [
          10, 10,
          20, 10,
          20, 20,
          10, 20
        ]
      }
    },

    "Page.getNavigationHistory": {
      currentIndex: 1,
      entries: [
        {
          id: 1,
          url: "http://127.0.0.1:3000/a"
        },
        {
          id: 2,
          url: "http://127.0.0.1:3000/b"
        }
      ]
    },

    "Page.captureScreenshot": {
      data: Buffer.from("test-image").toString("base64")
    }
  };

  let buffered = "";

  writable.on("data", chunk => {
    buffered += chunk.toString("utf8");

    let index;

    while ((index = buffered.indexOf("\0")) !== -1) {
      const message = JSON.parse(
        buffered.slice(0, index)
      );

      buffered = buffered.slice(index + 1);

      child.calls.push(message);

      const reply = () => {
        if (
          child.killed ||
          readable.destroyed ||
          readable.writableEnded
        ) {
          return;
        }

        readable.write(
          JSON.stringify({
            id: message.id,
            result: results[message.method] || {}
          }) + "\0"
        );

        if (message.method === "Browser.close") {
          child.kill();
        }
      };

      const wait = gate?.(message);

      if (wait) {
        void wait.then(reply);
      } else {
        reply();
      }
    }
  });

  return child;
}

async function setupSessionManager(t, options = {}) {
  const configDir = await mkdtemp(
    join(tmpdir(), "devmoter-browser-regression-")
  );

  const previews = new Map([
    [PROJECT_ID, preview()]
  ]);

  const listeners = new Map([
    [3000, "socket:3000"],
    [3001, "socket:3001"]
  ]);

  const spawns = [];
  const relays = [];

  const manager = createBrowserSessionManager({
    configDir,

    resolveProject: options.resolveProject || (
      async id => ({
        id,
        path: configDir,
        name: id
      })
    ),

    getPreview: id => previews.get(id) || null,

    readPreviewListener: (_host, port) =>
      listeners.get(Number(port)) || null,

    resolvePreviewHost: () => "127.0.0.1",

    env: {
      DEVMOTER_BROWSER_AUTOMATION: "1",
      DEVMOTER_SANDBOX: "required",
      PATH: ""
    },

    spawnSyncImpl: probe,

    spawnImpl: (_command, _args, spawnOptions) => {
      const child = fakeChrome({
        gate: options.gate
      });

      spawns.push({
        child,
        options: spawnOptions
      });

      return child;
    },

    startRelay: async relayOptions => {
      const relay = {
        options: relayOptions,
        closed: false,

        close() {
          this.closed = true;
        }
      };

      relays.push(relay);

      if (options.beforeRelayReady) {
        await options.beforeRelayReady(relay);
      }

      return relay;
    },

    listProcesses: () => [],

    limits: {
      sweepMs: 0,
      commandTimeoutMs: 2000,
      maxQueuedActions: 8,
      ...options.limits
    }
  });

  t.after(async () => {
    await manager.stopAll();

    await rm(configDir, {
      recursive: true,
      force: true
    });
  });

  return {
    manager,
    previews,
    listeners,
    spawns,
    relays
  };
}

function requestBody(method, payload, headers = {}) {
  const chunks = payload === undefined
    ? []
    : [Buffer.from(JSON.stringify(payload))];

  const req = Readable.from(chunks);

  req.method = method;
  req.headers = headers;

  req.socket = {
    remoteAddress: "127.0.0.1"
  };

  return req;
}

function responseRecorder() {
  return {
    statusCode: null,
    headers: {},
    body: null,

    writeHead(statusCode, headers = {}) {
      this.statusCode = statusCode;
      this.headers = headers;
    },

    removeHeader(name) {
      delete this.headers[name];
    },

    end(body = "") {
      this.body = body;
    },

    json() {
      return JSON.parse(
        Buffer.isBuffer(this.body)
          ? this.body.toString("utf8")
          : String(this.body)
      );
    }
  };
}

async function callAgent({
  manager,
  tokens,
  token,
  decide,
  path,
  payload
}) {
  const req = requestBody(
    "POST",
    payload,
    {
      host: "127.0.0.1:8787",
      authorization: `Bearer ${token}`
    }
  );

  const res = responseRecorder();

  const handled = await handleBrowserAgentRequest(
    req,
    res,
    new URL(path, "http://127.0.0.1:8787"),
    {
      manager,
      tokens,
      decide,
      audit: {
        record() {
          return Promise.resolve();
        }
      }
    }
  );

  assert.equal(handled, true);

  return {
    status: res.statusCode,
    body: res.json()
  };
}

async function setupAdvancedApi(t, options = {}) {
  const configDir = await mkdtemp(
    join(tmpdir(), "devmoter-preview-regression-")
  );

  const api = createAdvancedApi({
    configDir,
    homeDir: configDir,

    getProjectById: async id => ({
      id,
      path: configDir,
      name: id
    }),

    env: {
      DEVMOTER_PREVIEW_ALLOWED_PORTS: "3000,3001"
    },

    fetchImpl: options.fetchImpl || (
      async () => new Response("ok")
    ),

    readPreviewListener: (_host, port) =>
      `socket:${port}`
  });

  api.previews.set(
    PROJECT_ID,
    preview({
      token: "a".repeat(48)
    })
  );

  t.after(async () => {
    await api.remoteBrowser.stopAll();

    await rm(configDir, {
      recursive: true,
      force: true
    });
  });

  async function call(method, path, payload) {
    const req = requestBody(method, payload);
    const res = responseRecorder();

    const handled = await api.handle(
      req,
      res,
      new URL(path, "http://127.0.0.1:8787")
    );

    assert.equal(handled, true);

    return {
      status: res.statusCode,
      body: res.json()
    };
  }

  return {
    api,
    call
  };
}

const PREVIEW_PATH =
  `/api/projects/${PROJECT_ID}/web-preview`;

// ---------------------------------------------------------------------------
// #165: Agent policy decisions
// ---------------------------------------------------------------------------

test("#165 explicit deny cannot become allow through contradictory no-match metadata", () => {
  for (const result of [
    {
      decision: "deny"
    },
    {
      decision: "deny",
      matched: true
    },
    {
      decision: "deny",
      matched: false
    },
    {
      decision: "deny",
      matched: false,
      ruleId: null
    }
  ]) {
    const decision = policyDecision(result);

    assert.equal(decision.decision, "deny");
    assert.equal(decision.code, "policy_denied");
  }
});

test("#165 explicit ask does not grant browser permissions", () => {
  for (const result of [
    {
      decision: "ask"
    },
    {
      decision: "ask",
      matched: true
    },
    {
      decision: "ask",
      ruleId: "approval-rule"
    },
    {
      decision: "ask",
      matched: false,
      ruleId: "approval-rule"
    }
  ]) {
    const decision = policyDecision(result);

    assert.equal(decision.decision, "deny");
    assert.equal(
      decision.code,
      "approval_unavailable"
    );
  }
});

test("#165 malformed policy responses fail closed", () => {
  const malformed = [
    {},
    [],
    true,
    false,
    0,
    "allow",
    "deny",
    {
      matched: false
    },
    {
      decision: "unknown",
      matched: false
    },
    {
      decision: "ALLOW",
      matched: false
    },
    {
      decision: "allow",
      matched: false
    },
    {
      decision: "allow",
      matched: "false"
    },
    {
      decision: "allow",
      ruleId: {}
    },
    {
      decision: "allow",
      ruleId: []
    },
    Promise.resolve({
      decision: "allow"
    })
  ];

  for (const result of malformed) {
    const decision = policyDecision(result);

    assert.equal(decision.decision, "deny");
    assert.equal(decision.code, "policy_invalid");
  }

  const invalidEvaluator = decideBrowserAction({
    record: RECORD,
    type: "click",
    decide: "allow"
  });

  assert.equal(invalidEvaluator.decision, "deny");
  assert.equal(
    invalidEvaluator.code,
    "policy_invalid"
  );
});

test("#165 evaluator exceptions and throwing properties fail closed", () => {
  const thrown = decideBrowserAction({
    record: RECORD,
    type: "click",

    decide() {
      throw new Error("test-private-error");
    }
  });

  assert.equal(thrown.decision, "deny");
  assert.equal(thrown.code, "policy_error");

  assert.equal(
    JSON.stringify(thrown).includes(
      "test-private-error"
    ),
    false
  );

  const malformed = {
    get decision() {
      throw new Error("test-private-property");
    }
  };

  const decision = policyDecision(malformed);

  assert.equal(decision.decision, "deny");
  assert.equal(decision.code, "policy_error");

  assert.equal(
    JSON.stringify(decision).includes(
      "test-private-property"
    ),
    false
  );
});

test("#165 policy engine integration preserves no-match and deny/ask precedence", () => {
  const engine = createPolicyEngine([]);

  const decide = input => engine.decide(input);

  const check = (type = "click", record = RECORD) =>
    decideBrowserAction({
      record,
      type,
      decide
    });

  // Policy contract: an unmatched rule is distinct from an explicitly
  // matched approval requirement. Since AC-1 the unmatched case denies by
  // default (policy_default_deny) instead of falling back to allow.
  const unmatched = engine.decide({
    tool: "browser",
    action: "browser.act",
    mode: "agent"
  });

  assert.equal(unmatched.matched, false);
  assert.equal(unmatched.ruleId, null);
  assert.equal(check().decision, "deny");
  assert.equal(check().code, "policy_default_deny");

  engine.setRules([
    {
      tool: "browser",
      action: "browser.act",
      effect: "allow"
    },
    {
      tool: "browser",
      action: "browser.act",
      effect: "ask"
    }
  ]);

  assert.equal(
    check().code,
    "approval_unavailable"
  );

  engine.setRules([
    {
      tool: "browser",
      action: "browser.act",
      effect: "allow"
    },
    {
      tool: "browser",
      action: "browser.act",
      effect: "ask"
    },
    {
      // Anonymous rules must still be enforced.
      tool: "browser",
      action: "browser.act",
      effect: "deny"
    }
  ]);

  assert.equal(check().code, "policy_denied");
  // browser.read has no matching rule here: AC-1 default-deny applies.
  assert.equal(check("dom").decision, "deny");
  assert.equal(check("dom").code, "policy_default_deny");

  assert.equal(
    check(
      "click",
      {
        capabilities: ["browser.read"]
      }
    ).code,
    "capability_denied"
  );

  assert.equal(
    check("evaluate").code,
    "action_denied"
  );
});

test("#165 denied HTTP operations never reach browser start, driver acquisition or action execution", async () => {
  const tokens = createBrowserAgentTokens();

  const { token } = tokens.issue({
    projectId: PROJECT_ID,
    deviceId: DEVICE_ID,
    capabilities: [
      "browser.read",
      "browser.act"
    ]
  });

  let starts = 0;
  let acquisitions = 0;
  let actions = 0;

  const manager = {
    status() {
      return {
        session: {
          id: "test-session",
          active: true,
          driver: {
            holder: null,
            generation: 1
          }
        },
        otherDeviceSession: false
      };
    },

    async start() {
      starts += 1;
      throw new Error("Unexpected browser start");
    },

    acquireDriver() {
      acquisitions += 1;
      throw new Error("Unexpected driver acquisition");
    },

    async act() {
      actions += 1;
      throw new Error("Unexpected browser action");
    }
  };

  const deniedPolicies = [
    {
      decision: "deny",
      matched: false
    },
    {
      decision: "ask",
      matched: true
    },
    {
      matched: false
    }
  ];

  for (const policy of deniedPolicies) {
    for (const [path, payload] of [
      [
        "/api/browser/agent/open",
        {}
      ],
      [
        "/api/browser/agent/driver",
        {
          op: "acquire"
        }
      ],
      [
        "/api/browser/agent/actions",
        {
          action: {
            type: "click",
            x: 10,
            y: 10
          }
        }
      ]
    ]) {
      const response = await callAgent({
        manager,
        tokens,
        token,
        decide: () => policy,
        path,
        payload
      });

      assert.equal(response.status, 403);
    }
  }

  assert.equal(starts, 0);
  assert.equal(acquisitions, 0);
  assert.equal(actions, 0);
});

// ---------------------------------------------------------------------------
// #166: Preview mutation and startup races
// ---------------------------------------------------------------------------

test("#166 cancellation during project resolution prevents Chromium creation", {
  timeout: 5000
}, async t => {
  const resolving = deferred();
  const release = deferred();

  let fixture;

  fixture = await setupSessionManager(t, {
    resolveProject: async id => {
      resolving.resolve();

      await release.promise;

      return {
        id,
        path: tmpdir(),
        name: id
      };
    }
  });

  const pending = fixture.manager.start(
    PROJECT_ID,
    DEVICE
  );

  const rejected = assert.rejects(
    pending,
    hasCode("preview_changed")
  );

  try {
    await resolving.promise;

    fixture.previews.delete(PROJECT_ID);

    await fixture.manager.stopProject(
      PROJECT_ID
    );

    assert.equal(fixture.spawns.length, 0);
  } finally {
    release.resolve();
  }

  await rejected;

  assert.equal(fixture.spawns.length, 0);

  assert.equal(
    fixture.manager.status(
      PROJECT_ID,
      {
        ...DEVICE,
        capability: false
      }
    ).session,
    null
  );
});

const startupChanges = [
  {
    name: "preview stop",

    async change(fixture) {
      fixture.previews.delete(PROJECT_ID);

      await fixture.manager.stopProject(
        PROJECT_ID
      );
    }
  },

  {
    name: "preview restart with the same identity",

    async change(fixture) {
      await fixture.manager.stopProject(
        PROJECT_ID
      );
    }
  },

  {
    name: "preview port replacement",

    async change(fixture) {
      fixture.previews.set(
        PROJECT_ID,
        preview({
          port: 3001,
          listener: "socket:3001"
        })
      );
    }
  },

  {
    name: "preview token rotation",

    async change(fixture) {
      fixture.previews.set(
        PROJECT_ID,
        preview({
          token: "replacement-token"
        })
      );
    }
  },

  {
    name: "preview listener replacement",

    async change(fixture) {
      fixture.listeners.set(
        3000,
        "socket:replacement"
      );
    }
  },

  {
    name: "preview registration listener mismatch",

    async change(fixture) {
      fixture.previews.set(
        PROJECT_ID,
        preview({
          listener: "socket:unapproved"
        })
      );
    }
  }
];

for (const scenario of startupChanges) {
  test(
    `#166 ${scenario.name} during relay preparation never spawns Chromium`,
    {
      timeout: 5000
    },
    async t => {
      const reached = deferred();
      const release = deferred();

      const fixture = await setupSessionManager(t, {
        beforeRelayReady: async () => {
          reached.resolve();

          await release.promise;
        }
      });

      const pending = fixture.manager.start(
        PROJECT_ID,
        DEVICE
      );

      const rejected = assert.rejects(
        pending,
        hasCode("preview_changed")
      );

      try {
        await reached.promise;

        assert.equal(fixture.spawns.length, 0);

        await scenario.change(fixture);
      } finally {
        release.resolve();
      }

      await rejected;

      assert.equal(
        fixture.spawns.length,
        0,
        "Cancelled startup must not spawn Chromium"
      );

      assert.equal(
        fixture.relays.length,
        1
      );

      assert.equal(
        fixture.relays[0].closed,
        true,
        "Prepared relay must be closed"
      );

      assert.equal(
        fixture.manager.status(
          PROJECT_ID,
          {
            ...DEVICE,
            capability: false
          }
        ).session,
        null
      );
    }
  );
}

test("#166 a session is not publicly visible until initial navigation completes", {
  timeout: 5000
}, async t => {
  const navigation = gateOn(
    message => message.method === "Page.navigate"
  );

  const fixture = await setupSessionManager(t, {
    gate: message => navigation.gate(message)
  });

  const pending = fixture.manager.start(
    PROJECT_ID,
    DEVICE
  );

  try {
    await navigation.reached;

    assert.equal(fixture.spawns.length, 1);

    const status = fixture.manager.status(
      PROJECT_ID,
      {
        ...DEVICE,
        capability: false
      }
    );

    assert.equal(status.session, null);

    assert.equal(
      status.otherDeviceSession,
      false,
      "An internal startup is not another device's session"
    );
  } finally {
    navigation.release();
  }

  const { session } = await pending;

  assert.equal(session.active, true);

  assert.equal(
    fixture.manager.status(
      PROJECT_ID,
      {
        ...DEVICE,
        capability: false
      }
    ).session.id,
    session.id
  );
});

test("#166 stopping during initial navigation never publishes the cancelled session", {
  timeout: 5000
}, async t => {
  const navigation = gateOn(
    message => message.method === "Page.navigate"
  );

  const fixture = await setupSessionManager(t, {
    gate: message => navigation.gate(message)
  });

  const pending = fixture.manager.start(
    PROJECT_ID,
    DEVICE
  );

  const rejected = assert.rejects(
    pending,
    hasCode("preview_changed")
  );

  try {
    await navigation.reached;

    fixture.previews.delete(PROJECT_ID);

    await fixture.manager.stopProject(
      PROJECT_ID
    );
  } finally {
    navigation.release();
  }

  await rejected;

  assert.equal(
    fixture.spawns[0].child.killed,
    true
  );

  assert.equal(
    fixture.manager.status(
      PROJECT_ID,
      {
        ...DEVICE,
        capability: false
      }
    ).session,
    null
  );
});

test("#166 changed preview identity blocks relay authorization during startup", {
  timeout: 5000
}, async t => {
  const navigation = gateOn(
    message => message.method === "Page.navigate"
  );

  const fixture = await setupSessionManager(t, {
    gate: message => navigation.gate(message)
  });

  const pending = fixture.manager.start(
    PROJECT_ID,
    DEVICE
  );

  const rejected = assert.rejects(
    pending,
    hasCode("preview_changed")
  );

  try {
    await navigation.reached;

    const authorize = fixture.relays[0].options.allow;

    assert.equal(authorize(), true);

    fixture.previews.set(
      PROJECT_ID,
      preview({
        token: "rotated-during-navigation"
      })
    );

    assert.equal(
      authorize(),
      false,
      "A relay must not authorize a replaced preview"
    );
  } finally {
    navigation.release();
  }

  await rejected;

  assert.equal(
    fixture.manager.status(
      PROJECT_ID,
      {
        ...DEVICE,
        capability: false
      }
    ).session,
    null
  );
});

test("#166 DELETE revokes the old approval before awaiting browser cleanup", {
  timeout: 5000
}, async t => {
  const { api, call } = await setupAdvancedApi(t);

  const cleanupEntered = deferred();
  const releaseCleanup = deferred();

  let remoteStops = 0;

  api.remoteBrowser.stopProject = async id => {
    assert.equal(id, PROJECT_ID);

    remoteStops += 1;

    return {
      ok: true
    };
  };

  api.browser.stop = async () => {
    cleanupEntered.resolve();

    await releaseCleanup.promise;

    return {
      ok: true
    };
  };

  const deleting = call(
    "DELETE",
    PREVIEW_PATH
  );

  try {
    await cleanupEntered.promise;

    assert.equal(
      api.previews.has(PROJECT_ID),
      false,
      "Approval is invalid before waiting for cleanup"
    );

    assert.equal(
      remoteStops,
      1,
      "Remote startup tickets must already be cancelled"
    );

    const status = await call(
      "GET",
      PREVIEW_PATH
    );

    assert.equal(status.status, 200);
    assert.equal(status.body.preview, null);
  } finally {
    releaseCleanup.resolve();
  }

  const deleted = await deleting;

  assert.equal(deleted.status, 200);
  assert.equal(deleted.body.ok, true);
});

test("#166 POST and DELETE are serialized for the same project", {
  timeout: 5000
}, async t => {
  const probeEntered = deferred();
  const releaseProbe = deferred();

  const { api, call } = await setupAdvancedApi(t, {
    fetchImpl: async () => {
      probeEntered.resolve();

      await releaseProbe.promise;

      return new Response("ok");
    }
  });

  api.browser.stop = async () => ({
    ok: true
  });

  api.remoteBrowser.stopProject = async () => ({
    ok: true
  });

  const replacing = call(
    "POST",
    PREVIEW_PATH,
    {
      host: "127.0.0.1",
      port: 3001
    }
  );

  await probeEntered.promise;

  let deleteCompleted = false;

  const deleting = call(
    "DELETE",
    PREVIEW_PATH
  ).then(result => {
    deleteCompleted = true;

    return result;
  });

  try {
    await nextTurn();

    assert.equal(
      deleteCompleted,
      false,
      "DELETE waits for the earlier preview mutation"
    );
  } finally {
    releaseProbe.resolve();
  }

  const [replacement, deletion] =
    await Promise.all([
      replacing,
      deleting
    ]);

  assert.equal(replacement.status, 200);
  assert.equal(deletion.status, 200);

  assert.equal(
    api.previews.has(PROJECT_ID),
    false,
    "An earlier POST must not resurrect a deleted preview"
  );
});

test("#166 failure from an obsolete proxy request cannot delete the replacement", {
  timeout: 5000
}, async t => {
  const oldFetchEntered = deferred();
  const oldFetchRelease = deferred();

  const { api, call } = await setupAdvancedApi(t, {
    fetchImpl: async target => {
      const url = new URL(target);

      if (url.port === "3000") {
        oldFetchEntered.resolve();

        await oldFetchRelease.promise;

        throw new Error(
          "Obsolete preview stopped responding"
        );
      }

      return new Response("ok");
    }
  });

  api.browser.stop = async () => ({
    ok: true
  });

  let stops = 0;

  api.remoteBrowser.stopProject = async () => {
    stops += 1;

    return {
      ok: true
    };
  };

  const oldToken = api.previews.get(
    PROJECT_ID
  ).token;

  const obsolete = call(
    "GET",
    `/api/live-preview/proxy/${oldToken}/`
  );

  await oldFetchEntered.promise;

  let replacementToken;

  try {
    const replacement = await call(
      "POST",
      PREVIEW_PATH,
      {
        host: "127.0.0.1",
        port: 3001
      }
    );

    assert.equal(replacement.status, 200);

    replacementToken =
      replacement.body.preview.token;

    assert.notEqual(
      replacementToken,
      oldToken
    );
  } finally {
    oldFetchRelease.resolve();
  }

  const failed = await obsolete;

  assert.equal(failed.status, 502);

  assert.equal(
    api.previews.get(PROJECT_ID).token,
    replacementToken
  );

  assert.equal(stops, 1);
});

// ---------------------------------------------------------------------------
// #167: Driver generation and CDP dispatch
// ---------------------------------------------------------------------------

test("#167 takeover between key-down and key-up blocks the old generation and queued input", {
  timeout: 5000
}, async t => {
  const keyDown = gateOn(
    message =>
      message.method === "Input.dispatchKeyEvent" &&
      message.params?.type === "keyDown"
  );

  const fixture = await setupSessionManager(t, {
    gate: message => keyDown.gate(message)
  });

  const { session } =
    await fixture.manager.start(
      PROJECT_ID,
      {
        ...DEVICE,
        driver: "agent"
      }
    );

  const oldDriver = {
    ...DEVICE,
    holder: "agent",
    generation: session.driver.generation
  };

  const running = fixture.manager.act(
    session.id,
    {
      type: "press",
      key: "Enter"
    },
    oldDriver
  );

  const runningRejected = assert.rejects(
    running,
    hasCode("driver_stale")
  );

  let queuedRejected;
  let userAction;

  try {
    await keyDown.reached;

    const queued = fixture.manager.act(
      session.id,
      {
        type: "type",
        text: "old-generation"
      },
      oldDriver
    );

    queuedRejected = assert.rejects(
      queued,
      hasCode("driver_stale")
    );

    const takeover =
      fixture.manager.acquireDriver(
        session.id,
        {
          ...DEVICE,
          holder: "user"
        }
      );

    assert.ok(
      takeover.generation >
      oldDriver.generation
    );

    userAction = fixture.manager.act(
      session.id,
      {
        type: "type",
        text: "new-generation"
      },
      {
        ...DEVICE,
        holder: "user",
        generation: takeover.generation
      }
    );
  } finally {
    keyDown.release();
  }

  await runningRejected;
  await queuedRejected;

  assert.equal(
    (await userAction).ok,
    true
  );

  const calls = fixture.spawns[0].child.calls;

  const keyEvents = calls
    .filter(
      call =>
        call.method === "Input.dispatchKeyEvent"
    )
    .map(call => call.params.type);

  assert.deepEqual(
    keyEvents,
    ["keyDown"],
    "The old driver's keyUp must never be dispatched"
  );

  const typed = calls
    .filter(
      call => call.method === "Input.insertText"
    )
    .map(call => call.params.text);

  assert.deepEqual(
    typed,
    ["new-generation"],
    "Queued stale input must be skipped"
  );
});

test("#167 takeover during coordinate lookup prevents all subsequent mouse input", {
  timeout: 5000
}, async t => {
  const metrics = gateOn(
    message =>
      message.method === "Page.getLayoutMetrics"
  );

  const fixture = await setupSessionManager(t, {
    gate: message => metrics.gate(message)
  });

  const { session } =
    await fixture.manager.start(
      PROJECT_ID,
      {
        ...DEVICE,
        driver: "agent"
      }
    );

  const clicking = fixture.manager.act(
    session.id,
    {
      type: "click",
      x: 15,
      y: 20
    },
    {
      ...DEVICE,
      holder: "agent",
      generation: session.driver.generation
    }
  );

  const rejected = assert.rejects(
    clicking,
    hasCode("driver_stale")
  );

  try {
    await metrics.reached;

    fixture.manager.acquireDriver(
      session.id,
      {
        ...DEVICE,
        holder: "user"
      }
    );
  } finally {
    metrics.release();
  }

  await rejected;

  assert.equal(
    fixture.spawns[0].child.calls.some(
      call =>
        call.method === "Input.dispatchMouseEvent"
    ),
    false
  );
});

test("#167 reacquiring the same holder still invalidates all earlier generations", {
  timeout: 5000
}, async t => {
  const fixture = await setupSessionManager(t);

  const { session } =
    await fixture.manager.start(
      PROJECT_ID,
      DEVICE
    );

  const originalGeneration =
    session.driver.generation;

  const reacquired =
    fixture.manager.acquireDriver(
      session.id,
      {
        ...DEVICE,
        holder: "user"
      }
    );

  assert.ok(
    reacquired.generation > originalGeneration
  );

  await assert.rejects(
    fixture.manager.act(
      session.id,
      {
        type: "type",
        text: "stale"
      },
      {
        ...DEVICE,
        generation: originalGeneration
      }
    ),
    hasCode("driver_stale")
  );

  assert.equal(
    fixture.spawns[0].child.calls.some(
      call =>
        call.method === "Input.insertText"
    ),
    false
  );

  const accepted = await fixture.manager.act(
    session.id,
    {
      type: "type",
      text: "current"
    },
    {
      ...DEVICE,
      generation: reacquired.generation
    }
  );

  assert.equal(accepted.ok, true);
});
