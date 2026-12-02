import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  access,
  mkdtemp,
  realpath,
  rm
} from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  isAbsolute,
  join,
  relative
} from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import {
  CodexBridge
} from "../server/codex-bridge.mjs";

import {
  createOpenCodeClient
} from "../server/opencode-api.mjs";

import {
  canonicalOpenCodeEvent,
  createSseReader,
  lastAssistantText,
  lastTurnFailure
} from "../server/opencode-adapter.mjs";

const TARGETS = Object.freeze({
  codex: {
    bin: "codex",
    version: "0.160.0"
  },
  "opencode-v1": {
    bin: "opencode",
    version: "1.19.5",
    generation: "v1"
  },
  "opencode-v2": {
    bin: "opencode",
    version: "2.0.9",
    generation: "v2"
  }
});

const RPC_TIMEOUT = 15000;
const TURN_TIMEOUT = 120000;
const MAX_EVENTS = 20000;

const children = new Set();

let targetName = "";
let target = null;
let phase = "preflight";
let workspace = null;
let childEnv = null;

function check(condition, code) {
  if (!condition) {
    throw new Error(code);
  }
}

function textId(value) {
  return typeof value === "string" && value.length > 0;
}

function inside(parent, candidate) {
  const rel = relative(parent, candidate);

  return rel !== ".." &&
    !rel.startsWith("../") &&
    !isAbsolute(rel);
}

async function waitFor(predicate, timeoutMs = TURN_TIMEOUT) {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const value = await predicate();

    if (value) return value;

    await sleep(100);
  }

  throw new Error("contract_timeout");
}

async function stage(name, action) {
  phase = name;

  const result = await action();

  process.stdout.write(
    `PASS ${targetName}@${target.version} ${name}\n`
  );

  return result;
}

function restrictedEnvironment() {
  const env = {};

  for (const name of [
    "HOME",
    "PATH",
    "USER",
    "LOGNAME",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TMPDIR",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
    "XDG_CACHE_HOME",
    "XDG_RUNTIME_DIR",
    "CODEX_HOME",
    "OPENCODE_CONFIG",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR"
  ]) {
    if (typeof process.env[name] === "string") {
      env[name] = process.env[name];
    }
  }

  return env;
}

async function verifyEnvironment() {
  check(
    process.platform === "linux",
    "linux_required"
  );

  check(
    typeof process.getuid === "function" &&
      process.getuid() !== 0,
    "non_root_required"
  );

  check(
    process.env.DEVMOTER_CONTRACT_CONFIRM ===
      "isolated-test-account",
    "explicit_isolation_confirmation_required"
  );

  check(
    process.env.DEVMOTER_CONTRACT_NETWORK === "allow",
    "explicit_network_confirmation_required"
  );

  const configured = process.env.DEVMOTER_CONTRACT_HOME;

  check(
    typeof configured === "string" &&
      isAbsolute(configured),
    "dedicated_home_required"
  );

  const home = await realpath(configured);
  const actualHome = await realpath(process.env.HOME || "");

  check(
    home === actualHome,
    "dedicated_home_mismatch"
  );

  childEnv = restrictedEnvironment();
  childEnv.HOME = home;

  for (const name of [
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
    "XDG_CACHE_HOME",
    "CODEX_HOME",
    "OPENCODE_CONFIG"
  ]) {
    if (!childEnv[name]) continue;

    const resolved = await realpath(childEnv[name]);

    check(
      inside(home, resolved),
      "configuration_outside_test_home"
    );
  }

  workspace = await mkdtemp(
    join(tmpdir(), "devmoter-upstream-contract-")
  );
}

function verifyVersion(bin) {
  const result = spawnSync(bin, ["--version"], {
    cwd: workspace,
    env: childEnv,
    encoding: "utf8",
    timeout: 10000,
    maxBuffer: 64 * 1024,
    stdio: ["ignore", "pipe", "pipe"]
  });

  check(result.status === 0, "version_probe_failed");

  const output = String(result.stdout || "").trim();

  const match = /^(?:codex(?:-cli)?\s+|opencode\s+)?v?(\d+\.\d+\.\d+)$/
    .exec(output);

  check(
    match?.[1] === target.version,
    "pinned_version_mismatch"
  );
}

function spawnTracked(bin, args, options = {}) {
  const child = spawn(bin, args, {
    ...options,
    cwd: workspace,
    env: options.env || childEnv,
    detached: true,
    shell: false
  });

  children.add(child);

  child.on("error", () => {});

  return child;
}

async function stopChild(child) {
  if (!child) return;

  const pid = child.pid;

  if (!Number.isInteger(pid) || pid <= 0) {
    children.delete(child);
    return;
  }

  try {
    process.kill(-pid, "SIGTERM");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }

  await sleep(300);

  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }

  await waitFor(
    () => child.exitCode !== null ||
      child.signalCode !== null,
    5000
  );

  children.delete(child);
}

class EventTape {
  constructor() {
    this.events = [];
    this.failed = false;
  }

  push(event) {
    if (this.events.length >= MAX_EVENTS) {
      this.failed = true;
      return;
    }

    this.events.push(event);
  }

  mark() {
    return this.events.length;
  }

  find(from, predicate) {
    return waitFor(() => {
      check(!this.failed, "event_stream_failed");

      for (let i = from; i < this.events.length; i++) {
        if (predicate(this.events[i])) {
          return this.events[i];
        }
      }

      return null;
    });
  }
}

function createCodex() {
  const tape = new EventTape();

  const bridge = new CodexBridge({
    bin: process.env.DEVMOTER_CONTRACT_CODEX_BIN ||
      target.bin,

    cwd: workspace,

    spawnImpl: (bin, args, options) => spawnTracked(
      bin,
      args,
      {
        ...options,
        env: childEnv
      }
    )
  });

  bridge.on("notification", event => {
    tape.push({
      kind: "notification",
      ...event
    });
  });

  bridge.on("server-request", event => {
    tape.push({
      kind: "request",
      ...event
    });
  });

  bridge.on("offline", () => {
    tape.failed = true;
  });

  return { bridge, tape };
}

async function rpc(bridge, method, params = {}) {
  return bridge.request(method, params, {
    timeoutMs: RPC_TIMEOUT
  });
}

async function codexTurn(bridge, threadId, text) {
  const model = process.env.DEVMOTER_CONTRACT_CODEX_MODEL;

  const response = await rpc(bridge, "turn/start", {
    threadId,
    input: [{ type: "text", text }],
    ...(model ? { model } : {})
  });

  check(textId(response?.turn?.id), "invalid_turn_id");

  return response.turn.id;
}

function codexCompleted(tape, from, threadId, turnId) {
  return tape.find(from, event => (
    event.method === "turn/completed" &&
    event.params?.threadId === threadId &&
    event.params?.turn?.id === turnId
  ));
}

function codexApproval(tape, from, threadId, turnId) {
  return tape.find(from, event => (
    event.kind === "request" &&
    [
      "item/commandExecution/requestApproval",
      "item/fileChange/requestApproval"
    ].includes(event.method) &&
    event.params?.threadId === threadId &&
    event.params?.turnId === turnId
  ));
}

async function missingFile(name) {
  try {
    await access(join(workspace, name));
    return false;
  } catch (error) {
    if (error.code === "ENOENT") return true;
    throw error;
  }
}

async function runCodex() {
  let current = createCodex();

  const threadId = await stage(
    "thread-start",
    async () => {
      await current.bridge.start();

      const result = await rpc(
        current.bridge,
        "thread/start",
        {
          cwd: workspace,
          approvalPolicy: "on-request",
          sandbox: "read-only",
          ...(process.env.DEVMOTER_CONTRACT_CODEX_MODEL
            ? {
                model:
                  process.env.DEVMOTER_CONTRACT_CODEX_MODEL
              }
            : {})
        }
      );

      check(
        textId(result?.thread?.id),
        "invalid_thread_id"
      );

      return result.thread.id;
    }
  );

  await stage("streaming", async () => {
    const { bridge, tape } = current;

    const from = tape.mark();

    const turnId = await codexTurn(
      bridge,
      threadId,
      "Reply with CONTRACT_STREAM_OK. " +
        "Do not use tools or inspect files."
    );

    const delta = await tape.find(from, event => (
      event.method === "item/agentMessage/delta" &&
      event.params?.threadId === threadId &&
      event.params?.turnId === turnId
    ));

    check(
      textId(delta.params?.itemId),
      "missing_delta_item_id"
    );

    check(
      textId(delta.params?.delta),
      "missing_delta_text"
    );

    const end = await codexCompleted(
      tape,
      from,
      threadId,
      turnId
    );

    check(
      end.params.turn.status === "completed",
      "unexpected_turn_status"
    );

    const streamed = tape.events
      .slice(from)
      .filter(event => (
        event.method === "item/agentMessage/delta" &&
        event.params?.threadId === threadId &&
        event.params?.turnId === turnId
      ))
      .map(event => event.params.delta)
      .join("");

    check(
      streamed.includes("CONTRACT_STREAM_OK"),
      "stream_content_missing"
    );
  });

  await stage("thread-resume", async () => {
    // A new process must recover the existing thread.
    await stopChild(current.bridge.child);

    current = createCodex();

    const result = await rpc(
      current.bridge,
      "thread/resume",
      {
        threadId,
        cwd: workspace,
        approvalPolicy: "on-request",
        sandbox: "read-only"
      }
    );

    check(
      result?.thread?.id === threadId,
      "resumed_thread_mismatch"
    );
  });

  await stage("approval-request-response", async () => {
    const { bridge, tape } = current;
    const from = tape.mark();
    const marker = "contract-approval.txt";

    check(
      await missingFile(marker),
      "fixture_already_exists"
    );

    const turnId = await codexTurn(
      bridge,
      threadId,
      "Request permission to create the empty file " +
        marker +
        " in the current test directory. " +
        "Do not bypass approval. If declined, stop."
    );

    const request = await codexApproval(
      tape,
      from,
      threadId,
      turnId
    );

    check(
      request.id !== undefined &&
        request.id !== null,
      "approval_request_missing_id"
    );

    bridge.respondApproval(request.id, "decline");

    check(
      !bridge.serverRequests.has(String(request.id)),
      "approval_not_resolved"
    );

    await codexCompleted(
      tape,
      from,
      threadId,
      turnId
    );

    check(
      await missingFile(marker),
      "declined_operation_executed"
    );
  });

  await stage("interrupt", async () => {
    const { bridge, tape } = current;
    const from = tape.mark();
    const marker = "contract-interrupt.txt";

    const turnId = await codexTurn(
      bridge,
      threadId,
      "Request permission to create the empty file " +
        marker +
        " in the current test directory. " +
        "Wait for permission before writing."
    );

    await codexApproval(
      tape,
      from,
      threadId,
      turnId
    );

    await rpc(bridge, "turn/interrupt", {
      threadId,
      turnId
    });

    const end = await codexCompleted(
      tape,
      from,
      threadId,
      turnId
    );

    check(
      end.params.turn.status === "interrupted",
      "interrupt_status_mismatch"
    );

    check(
      await missingFile(marker),
      "interrupted_operation_executed"
    );
  });
}

async function availablePort() {
  const server = createServer();

  server.listen(0, "127.0.0.1");

  await once(server, "listening");

  const { port } = server.address();

  await new Promise((resolve, reject) => {
    server.close(error => {
      if (error) reject(error);
      else resolve();
    });
  });

  return port;
}

async function openEventStream({
  origin,
  client,
  headers,
  tape,
  generation
}) {
  const controller = new AbortController();

  const timer = setTimeout(
    () => controller.abort(),
    RPC_TIMEOUT
  );

  let response;

  try {
    const path = await client.eventPath();

    response = await fetch(origin + path, {
      headers: headers({
        accept: "text/event-stream"
      }),
      redirect: "error",
      signal: controller.signal
    });

    check(response.ok, "sse_http_error");

    check(
      response.headers.get("content-type")
        ?.includes("text/event-stream"),
      "sse_content_type_mismatch"
    );

    check(Boolean(response.body), "sse_body_missing");
  } finally {
    clearTimeout(timer);
  }

  const decode = new TextDecoder();
  const read = createSseReader();

  const task = (async () => {
    try {
      for await (const chunk of response.body) {
        const frames = read(
          decode.decode(chunk, { stream: true })
        );

        for (const raw of frames) {
          const event = canonicalOpenCodeEvent(
            generation,
            raw
          );

          if (event) {
            tape.push({ raw, event });
          }
        }
      }

      if (!controller.signal.aborted) {
        tape.failed = true;
      }
    } catch {
      if (!controller.signal.aborted) {
        tape.failed = true;
      }
    }
  })();

  return {
    async close() {
      controller.abort();
      await task;
    }
  };
}

function openCodeDelta(tape, from, generation, sessionID) {
  return tape.find(from, item => {
    const { type, properties } = item.event;

    if (properties?.sessionID !== sessionID) {
      return false;
    }

    if (generation === "v1") {
      return type === "message.part.delta" &&
        properties.field === "text" &&
        textId(properties.delta);
    }

    return type === "session.text.delta" &&
      textId(properties.delta);
  });
}

function openCodeApproval(tape, from, sessionID) {
  return tape.find(from, item => (
    item.event.type === "permission.asked" &&
    item.event.properties?.sessionID === sessionID
  ));
}

async function runOpenCode() {
  const model = process.env.DEVMOTER_CONTRACT_OPENCODE_MODEL;
  const agent = process.env.DEVMOTER_CONTRACT_OPENCODE_AGENT ||
    "build";

  check(
    typeof model === "string" &&
      /^[^/\s]+\/[^/\s]+$/.test(model),
    "opencode_model_required"
  );

  const [providerID, modelID] = model.split("/");

  const port = await availablePort();
  const password = randomBytes(32).toString("hex");

  const origin = "http://127.0.0.1:" + port;

  const auth = "Basic " + Buffer.from(
    "opencode:" + password
  ).toString("base64");

  const headers = extra => ({
    ...extra,
    authorization: auth,
    "x-opencode-directory": workspace
  });

  const child = spawnTracked(
    process.env.DEVMOTER_CONTRACT_OPENCODE_BIN ||
      target.bin,
    [
      "serve",
      "--hostname", "127.0.0.1",
      "--port", String(port)
    ],
    {
      env: {
        ...childEnv,
        OPENCODE_SERVER_USERNAME: "opencode",
        OPENCODE_SERVER_PASSWORD: password,
        OPENCODE_DISABLE_AUTOUPDATE: "true"
      },
      stdio: ["ignore", "ignore", "ignore"]
    }
  );

  const newClient = () => createOpenCodeClient({
    baseUrl: origin,
    headers
  });

  let client = newClient();

  const info = await stage(
    "server-start-version",
    async () => {
      const detected = await waitFor(async () => {
        check(
          child.exitCode === null &&
            child.signalCode === null,
          "opencode_process_exited"
        );

        try {
          return await client.info({ refresh: true });
        } catch {
          return null;
        }
      }, 30000);

      check(
        detected.version === target.version,
        "server_version_mismatch"
      );

      check(
        detected.generation === target.generation,
        "api_generation_mismatch"
      );

      // Confirm this is a password-protected test listener.
      const unauthorized = await fetch(
        origin + detected.source,
        {
          redirect: "error",
          signal: AbortSignal.timeout(5000)
        }
      );

      await unauthorized.body?.cancel();

      check(
        [401, 403].includes(unauthorized.status),
        "upstream_auth_required"
      );

      return detected;
    }
  );

  const tape = new EventTape();

  const stream = await openEventStream({
    origin,
    client,
    headers,
    tape,
    generation: info.generation
  });

  try {
    const sessionID = await stage(
      "session-start",
      async () => {
        const session = await client.createSession({
          agent,
          model: {
            id: modelID,
            providerID
          }
        });

        check(
          textId(session?.id),
          "invalid_session_id"
        );

        return session.id;
      }
    );

    function sendPrompt(text) {
      let failed = false;

      const result = client.prompt(
        sessionID,
        {
          text,
          agent,
          model: {
            providerID,
            modelID
          }
        },
        {
          signal: AbortSignal.timeout(TURN_TIMEOUT)
        }
      ).catch(() => {
        failed = true;
      });

      return {
        async done() {
          await result;
          check(!failed, "prompt_request_failed");
        }
      };
    }

    async function waitIdle() {
      await client.waitForIdle(sessionID, {
        signal: AbortSignal.timeout(TURN_TIMEOUT)
      });

      const active = await client.active();

      check(
        !active[sessionID],
        "session_still_active"
      );
    }

    await stage("streaming", async () => {
      const from = tape.mark();

      const sent = sendPrompt(
        "Reply with CONTRACT_STREAM_OK. " +
          "Do not use tools or inspect files."
      );

      const delta = await openCodeDelta(
        tape,
        from,
        info.generation,
        sessionID
      );

      const props = delta.event.properties;

      if (info.generation === "v1") {
        check(
          textId(props.messageID),
          "missing_message_id"
        );

        check(
          textId(props.partID),
          "missing_part_id"
        );
      } else {
        check(
          textId(props.assistantMessageID),
          "missing_assistant_message_id"
        );

        check(
          Number.isInteger(props.ordinal),
          "missing_text_ordinal"
        );
      }

      await sent.done();
      await waitIdle();

      await waitFor(async () => {
        const context = await client.context(sessionID);

        return lastAssistantText(context)
          .includes("CONTRACT_STREAM_OK");
      });
    });

    await stage("session-resume", async () => {
      // OpenCode resumes an existing session by its persistent ID.
      client = newClient();

      const session = await client.session(sessionID);

      check(
        session?.id === sessionID,
        "resumed_session_mismatch"
      );

      const from = tape.mark();

      const sent = sendPrompt(
        "Reply with CONTRACT_RESUME_OK. Do not use tools."
      );

      await openCodeDelta(
        tape,
        from,
        info.generation,
        sessionID
      );

      await sent.done();
      await waitIdle();

      await waitFor(async () => {
        const context = await client.context(sessionID);

        return lastAssistantText(context)
          .includes("CONTRACT_RESUME_OK");
      });
    });

    await stage(
      "approval-request-response",
      async () => {
        const from = tape.mark();
        const marker = "contract-approval.txt";

        check(
          await missingFile(marker),
          "fixture_already_exists"
        );

        const sent = sendPrompt(
          "Use the shell tool to request permission " +
            "to create an empty file named " +
            marker +
            " in the current test directory. " +
            "Do not bypass permission. If denied, stop."
        );

        const asked = await openCodeApproval(
          tape,
          from,
          sessionID
        );

        const permission = asked.event.properties;

        check(
          textId(permission.id),
          "permission_id_missing"
        );

        check(
          textId(permission.action),
          "permission_action_missing"
        );

        check(
          Array.isArray(permission.resources),
          "permission_resources_missing"
        );

        const pending = await client.permissions(sessionID);

        check(
          pending.some(item => (
            item.id === permission.id &&
            item.sessionID === sessionID
          )),
          "permission_not_listed"
        );

        await client.replyPermission(
          sessionID,
          permission.id,
          "reject"
        );

        await tape.find(from, item => (
          item.event.type === "permission.replied" &&
          item.event.properties?.sessionID === sessionID &&
          item.event.properties?.requestID === permission.id &&
          item.event.properties?.decision === "reject"
        ));

        await sent.done();
        await waitIdle();

        const remaining = await client.permissions(sessionID);

        check(
          !remaining.some(item => item.id === permission.id),
          "permission_still_pending"
        );

        check(
          await missingFile(marker),
          "denied_operation_executed"
        );
      }
    );

    await stage("interrupt", async () => {
      const from = tape.mark();
      const marker = "contract-interrupt.txt";

      const sent = sendPrompt(
        "Use the shell tool to request permission " +
          "to create an empty file named " +
          marker +
          " in the current test directory. " +
          "Wait for approval."
      );

      await openCodeApproval(
        tape,
        from,
        sessionID
      );

      await client.interrupt(sessionID);
      await sent.done();
      await waitIdle();

      await waitFor(async () => {
        const context = await client.context(sessionID);

        return lastTurnFailure(context)?.outcome ===
          "interrupted";
      });

      const pending = await client.permissions(sessionID);

      check(
        pending.length === 0,
        "interrupted_permission_still_pending"
      );

      check(
        await missingFile(marker),
        "interrupted_operation_executed"
      );
    });
  } finally {
    await stream.close();
  }
}

async function cleanup() {
  let failed = false;

  for (const child of [...children]) {
    try {
      await stopChild(child);
    } catch {
      failed = true;
    }
  }

  if (workspace && !failed) {
    try {
      await rm(workspace, {
        recursive: true,
        force: true
      });
    } catch {
      failed = true;
    }
  }

  return !failed;
}

async function main() {
  targetName = process.argv[2];

  check(
    Object.hasOwn(TARGETS, targetName) &&
      process.argv.length === 3,
    "unsupported_target"
  );

  target = TARGETS[targetName];

  await verifyEnvironment();

  const bin = targetName === "codex"
    ? process.env.DEVMOTER_CONTRACT_CODEX_BIN ||
      target.bin
    : process.env.DEVMOTER_CONTRACT_OPENCODE_BIN ||
      target.bin;

  await stage("pinned-version", async () => {
    verifyVersion(bin);
  });

  if (targetName === "codex") {
    await runCodex();
  } else {
    await runOpenCode();
  }
}

let completed = false;

try {
  await main();
  completed = true;
} catch {
  // Never emit upstream payloads, credentials, raw stderr,
  // user configuration or model-generated text.
  const name = target
    ? `${targetName}@${target.version}`
    : "unknown-target";

  process.stderr.write(
    `FAIL ${name} ${phase}\n`
  );

  process.exitCode = 1;
} finally {
  const clean = await cleanup();

  if (!clean) {
    process.stderr.write(
      "FAIL cleanup; inspect the isolated test account\n"
    );

    process.exitCode = 1;
  }

  if (completed && clean) {
    process.stdout.write(
      `PASS ${targetName}@${target.version} all-contracts\n`
    );
  }
}
