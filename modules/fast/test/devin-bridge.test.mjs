import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { DevinBridge, parseDevinAuthStatus } from "../server/devin-bridge.mjs";

function fakeAcpChild(onMessage) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    return true;
  };

  let buffer = "";
  child.stdin.on("data", chunk => {
    buffer += chunk.toString("utf8");
    while (buffer.includes("\n")) {
      const index = buffer.indexOf("\n");
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      onMessage(JSON.parse(line), message => {
        child.stdout.write(JSON.stringify(message) + "\n");
      });
    }
  });
  return child;
}

const readyCli = async () => ({ resolvedPath: "fake-devin" });
const loggedInAuth = async () => "Logged in (via Devin).\n\nCredentials:\n  File: /home/test/.local/share/devin/credentials.toml\nUser:\n  Email: secret@example.test\n";

function standardFake(seen, notifications = []) {
  return fakeAcpChild((message, respond) => {
    seen.push(message);
    if (message.method === "initialize") {
      respond({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: "affogato", title: "Devin Agent" },
          agentCapabilities: { loadSession: true, promptCapabilities: { image: true } },
          authMethods: []
        }
      });
    }
    if (message.method === "session/new") {
      respond({
        jsonrpc: "2.0",
        id: message.id,
        result: { sessionId: "happy-path words", modes: {}, configOptions: [] }
      });
    }
    if (message.method === "session/prompt") {
      // Emit a session/update notification before the final result,
      // mimicking the real Devin ACP stream.
      respond({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: message.params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hi" } }
        }
      });
      respond({
        jsonrpc: "2.0",
        id: message.id,
        result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2 } }
      });
    }
  });
}

test("parseDevinAuthStatus distinguishes logged in / not logged in / unknown by leading text", () => {
  assert.equal(parseDevinAuthStatus("Logged in (via Devin).\n\nUser:\n  Email: a@b.test\n"), true);
  assert.equal(parseDevinAuthStatus("Not logged in.\n"), false);
  assert.equal(parseDevinAuthStatus("something unexpected"), null);
  assert.equal(parseDevinAuthStatus(""), null);
});

test("Devin bridge reports a missing CLI before spawn", async () => {
  let spawned = false;
  let authCalled = false;
  const bridge = new DevinBridge({
    bin: "fake-devin",
    cwd: "/workspace",
    prepareCli: async () => {
      const error = new Error("devin が見つからないよ。入れ方: curl -fsSL https://cli.devin.ai/install.sh | bash");
      error.code = "not_installed";
      error.status = 503;
      throw error;
    },
    runAuthStatus: async () => { authCalled = true; return "Logged in (via Devin)."; },
    spawnImpl: () => { spawned = true; return fakeAcpChild(() => {}); }
  });
  const health = await bridge.health();
  assert.equal(health.online, false);
  assert.equal(health.ready, false);
  assert.equal(health.code, "not_installed");
  assert.equal(health.loggedIn, false);
  assert.equal(spawned, false, "ACP child must not be spawned when CLI is missing");
  assert.equal(authCalled, false, "auth status must not run when CLI is missing");
  bridge.close();
});

test("Devin bridge performs initialize -> session/new -> session/prompt and re-emits session/update", async () => {
  const seen = [];
  const child = standardFake(seen);
  const bridge = new DevinBridge({
    bin: "fake-devin",
    cwd: "/workspace",
    prepareCli: readyCli,
    runAuthStatus: loggedInAuth,
    spawnImpl: () => child
  });
  const notifications = [];
  bridge.on("notification", event => notifications.push(event));

  const session = await bridge.request("session/new", { cwd: "/workspace", mcpServers: [] });
  assert.equal(session.sessionId, "happy-path words");
  assert.equal(seen[0].method, "initialize");
  assert.equal(seen[0].params.protocolVersion, 1);
  assert.equal(seen[1].method, "session/new");

  const result = await bridge.request("session/prompt", {
    sessionId: session.sessionId,
    prompt: [{ type: "text", text: "Say hi in one word" }]
  });
  assert.equal(result.stopReason, "end_turn");

  // session/update notification from the agent is re-emitted by the bridge
  const update = notifications.find(item => item.method === "session/update");
  assert.ok(update, "bridge should re-emit session/update notifications");
  assert.equal(update.params.update.sessionUpdate, "agent_message_chunk");
  assert.equal(update.params.update.content.text, "Hi");

  bridge.close();
});

test("Devin bridge cancel sends session/cancel as a notification", async () => {
  const seen = [];
  const child = standardFake(seen);
  const bridge = new DevinBridge({
    bin: "fake-devin",
    cwd: "/workspace",
    prepareCli: readyCli,
    runAuthStatus: loggedInAuth,
    spawnImpl: () => child
  });

  const session = await bridge.request("session/new", { cwd: "/workspace", mcpServers: [] });
  seen.length = 0;
  await bridge.cancel(session.sessionId);

  const cancelMsg = seen.find(item => item.method === "session/cancel");
  assert.ok(cancelMsg, "cancel should send session/cancel");
  assert.equal(cancelMsg.params.sessionId, session.sessionId);
  assert.equal("id" in cancelMsg, false, "session/cancel is a notification, not a request");

  bridge.close();
});

test("Devin bridge health uses auth status text: Logged in", async () => {
  const seen = [];
  const child = standardFake(seen);
  const bridge = new DevinBridge({
    bin: "fake-devin",
    cwd: "/workspace",
    prepareCli: readyCli,
    runAuthStatus: loggedInAuth,
    spawnImpl: () => child
  });
  const health = await bridge.health();
  assert.equal(health.online, true);
  assert.equal(health.ready, true);
  assert.equal(health.loggedIn, true);
  assert.equal(health.bin, "fake-devin");
  assert.ok(health.serverInfo, "health should include ACP serverInfo on success");
  assert.equal(health.serverInfo.agentInfo.name, "affogato");
  // Auth output (email etc.) must never leak into health
  assert.equal(JSON.stringify(health).includes("secret@example.test"), false);
  assert.equal(JSON.stringify(health).includes("credentials.toml"), false);
  bridge.close();
});

test("Devin bridge health uses auth status text: Not logged in", async () => {
  let spawned = false;
  const bridge = new DevinBridge({
    bin: "fake-devin",
    cwd: "/workspace",
    prepareCli: readyCli,
    runAuthStatus: async () => "Not logged in.\nRun `devin auth login` to authenticate.\n",
    spawnImpl: () => { spawned = true; return fakeAcpChild(() => {}); }
  });
  const health = await bridge.health();
  assert.equal(health.online, false);
  assert.equal(health.ready, false);
  assert.equal(health.loggedIn, false);
  assert.equal(health.code, "not_logged_in");
  assert.equal(spawned, false, "ACP child must not be spawned when not logged in");
  bridge.close();
});

function clientRequestFake(captured, agentRequest) {
  let pendingPrompt = null;
  return fakeAcpChild((message, respond) => {
    // Response from adapter (client) to the agent's client-request:
    // it has an id matching the agent request and no method.
    if (!message.method && message.id === "agent-req-1") {
      captured.push(message);
      if (pendingPrompt) {
        respond({
          jsonrpc: "2.0",
          id: pendingPrompt.id,
          result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2 } }
        });
        pendingPrompt = null;
      }
      return;
    }
    if (message.method === "initialize") {
      respond({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: "affogato", title: "Devin Agent" },
          agentCapabilities: { loadSession: true },
          authMethods: []
        }
      });
      return;
    }
    if (message.method === "session/new") {
      respond({
        jsonrpc: "2.0",
        id: message.id,
        result: { sessionId: "perm-session", modes: {}, configOptions: [] }
      });
      return;
    }
    if (message.method === "session/prompt") {
      pendingPrompt = message;
      // Agent sends a client-request to the client before finishing the turn.
      respond({
        jsonrpc: "2.0",
        id: "agent-req-1",
        method: agentRequest.method,
        params: agentRequest.params
      });
    }
  });
}

test("Devin requires explicit owner approval and never grants allow_always", async () => {
  const captured = [];
  const child = clientRequestFake(captured, {
    method: "session/request_permission",
    params: {
      sessionId: "perm-session",
      toolCall: { toolCallId: "tool-1", title: "Run a safe command", kind: "execute" },
      options: [
        { optionId: "allow-always-opt", name: "Allow always", kind: "allow_always" },
        { optionId: "allow-once-opt", name: "Allow once", kind: "allow_once" },
        { optionId: "reject-opt", name: "Reject", kind: "reject_once" }
      ]
    }
  });
  const bridge = new DevinBridge({
    bin: "fake-devin", cwd: "/workspace", prepareCli: readyCli,
    runAuthStatus: loggedInAuth, spawnImpl: () => child
  });
  let requests = 0;
  bridge.on("permission-request", request => {
    requests += 1;
    assert.equal(request.title, "Run a safe command");
    assert.equal(request.sessionId, "perm-session");
    assert.equal(bridge.pendingPermissionRequests().length, 1);
    assert.equal(bridge.resolvePermission({ requestId: request.requestId, sessionId: "wrong-session", decision: "allow_once" }), false);
    assert.equal(bridge.resolvePermission({ requestId: request.requestId, sessionId: request.sessionId, decision: "allow_always" }), false);
    assert.equal(bridge.resolvePermission({ requestId: request.requestId, sessionId: request.sessionId, decision: "allow_once" }), true);
    assert.equal(bridge.resolvePermission({ requestId: request.requestId, sessionId: request.sessionId, decision: "allow_once" }), false);
  });
  const session = await bridge.request("session/new", { cwd: "/workspace", mcpServers: [] });
  const result = await bridge.request("session/prompt", {
    sessionId: session.sessionId, prompt: [{ type: "text", text: "run safe command" }]
  });
  assert.equal(result.stopReason, "end_turn");
  assert.equal(requests, 1);
  assert.equal(captured.length, 1);
  assert.deepEqual(captured[0].result, { outcome: { outcome: "selected", optionId: "allow-once-opt" } });
  assert.equal(bridge.pendingPermissionRequests().length, 0);
  bridge.close();
});

test("Devin rejects permission without a UI answer when the timeout expires", async () => {
  const captured = [];
  const child = clientRequestFake(captured, {
    method: "session/request_permission",
    params: {
      sessionId: "perm-session",
      toolCall: { title: "Run command", kind: "execute" },
      options: [{ optionId: "allow-once-opt", kind: "allow_once" }]
    }
  });
  const bridge = new DevinBridge({
    bin: "fake-devin", cwd: "/workspace", prepareCli: readyCli,
    runAuthStatus: loggedInAuth, spawnImpl: () => child,
    permissionTimeoutMs: 50
  });
  const session = await bridge.request("session/new", { cwd: "/workspace", mcpServers: [] });
  const result = await bridge.request("session/prompt", {
    sessionId: session.sessionId, prompt: [{ type: "text", text: "run command" }]
  });
  assert.equal(result.stopReason, "end_turn");
  assert.deepEqual(captured[0].result, { outcome: { outcome: "cancelled" } });
  assert.equal(bridge.pendingPermissionRequests().length, 0);
  bridge.close();
});

test("Devin fails closed if only a persistent allow_always option is offered", async () => {
  const captured = [];
  const child = clientRequestFake(captured, {
    method: "session/request_permission",
    params: {
      sessionId: "perm-session",
      options: [{ optionId: "allow-forever", kind: "allow_always" }]
    }
  });
  const bridge = new DevinBridge({
    bin: "fake-devin", cwd: "/workspace", prepareCli: readyCli,
    runAuthStatus: loggedInAuth, spawnImpl: () => child
  });
  const session = await bridge.request("session/new", { cwd: "/workspace", mcpServers: [] });
  await bridge.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "command" }] });
  assert.deepEqual(captured[0].result, { outcome: { outcome: "cancelled" } });
  bridge.close();
});

test("Devin bridge leaves non-permission client requests to -32601 rejection", async () => {
  const captured = [];
  const child = clientRequestFake(captured, {
    method: "fs/read_text_file",
    params: { sessionId: "perm-session", path: "/workspace/secret.txt" }
  });
  const bridge = new DevinBridge({
    bin: "fake-devin",
    cwd: "/workspace",
    prepareCli: readyCli,
    runAuthStatus: loggedInAuth,
    spawnImpl: () => child
  });

  const session = await bridge.request("session/new", { cwd: "/workspace", mcpServers: [] });
  const result = await bridge.request("session/prompt", {
    sessionId: session.sessionId,
    prompt: [{ type: "text", text: "read a file" }]
  });
  assert.equal(result.stopReason, "end_turn");
  assert.equal(captured.length, 1, "adapter should respond to the agent's client request");
  assert.equal(captured[0].result, undefined);
  assert.ok(captured[0].error, "non-permission request should be rejected with an error");
  assert.equal(captured[0].error.code, -32601);

  bridge.close();
});

test("Devin bridge cleans up pending permissions on non-zero exit and recovers on retry", async () => {
  let spawnCount = 0;
  const bridge = new DevinBridge({
    bin: "fake-devin",
    cwd: "/workspace",
    prepareCli: readyCli,
    runAuthStatus: loggedInAuth,
    spawnImpl: () => {
      spawnCount += 1;
      if (spawnCount === 1) {
        const child = fakeAcpChild((msg, respond) => {
          if (msg.method === "initialize") {
            respond({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "devin", version: "1.0" } } });
          } else if (msg.method === "session/new") {
            respond({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "crash-session" } });
          } else if (msg.method === "session/prompt") {
            respond({
              jsonrpc: "2.0",
              id: "agent-req-crash",
              method: "session/request_permission",
              params: {
                sessionId: "crash-session",
                toolCall: { title: "Dangerous op", kind: "execute" },
                options: [{ optionId: "allow-once-opt", kind: "allow_once" }]
              }
            });
            setTimeout(() => {
              child.stdout.push('{"jsonrpc":"2.0","truncated":');
              child.emit("exit", 1, null);
              child.emit("close", 1, null);
            }, 20);
          }
        });
        return child;
      }
      return fakeAcpChild((msg, respond) => {
        if (msg.method === "initialize") {
          respond({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "devin", version: "1.0" } } });
        } else if (msg.method === "session/new") {
          respond({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "recovered-session" } });
        } else if (msg.method === "session/prompt") {
          respond({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        }
      });
    }
  });

  let offlineCount = 0;
  bridge.on("offline", () => {
    offlineCount += 1;
  });

  const session1 = await bridge.request("session/new", { cwd: "/workspace", mcpServers: [] });
  assert.equal(session1.sessionId, "crash-session");

  await assert.rejects(
    bridge.request("session/prompt", {
      sessionId: session1.sessionId,
      prompt: [{ type: "text", text: "trigger crash" }]
    })
  );

  assert.equal(offlineCount, 1);
  assert.equal(bridge.serverInfo, null);
  assert.equal(bridge.pendingPermissionRequests().length, 0);

  const session2 = await bridge.request("session/new", { cwd: "/workspace", mcpServers: [] });
  assert.equal(session2.sessionId, "recovered-session");
  const result2 = await bridge.request("session/prompt", {
    sessionId: session2.sessionId,
    prompt: [{ type: "text", text: "retry after crash" }]
  });
  assert.equal(result2.stopReason, "end_turn");
  assert.equal(spawnCount, 2);

  bridge.close();
});

test("Devin bridge cancel clears session pending permissions", async () => {
  const captured = [];
  const child = fakeAcpChild((msg, respond) => {
    if (msg.method === "initialize") {
      respond({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "devin", version: "1.0" } } });
    } else if (msg.method === "session/new") {
      respond({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "cancel-perm-session" } });
    } else if (msg.method === "session/prompt") {
      respond({
        jsonrpc: "2.0",
        id: "agent-req-cancel",
        method: "session/request_permission",
        params: {
          sessionId: "cancel-perm-session",
          toolCall: { title: "Pending op", kind: "execute" },
          options: [{ optionId: "allow-once-opt", kind: "allow_once" }]
        }
      });
      setTimeout(() => {
        respond({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "cancelled" } });
      }, 40);
    } else if (msg.id === "agent-req-cancel") {
      captured.push(msg);
    }
  });

  const bridge = new DevinBridge({
    bin: "fake-devin",
    cwd: "/workspace",
    prepareCli: readyCli,
    runAuthStatus: loggedInAuth,
    spawnImpl: () => child
  });

  const session = await bridge.request("session/new", { cwd: "/workspace", mcpServers: [] });
  bridge.once("permission-request", () => {
    assert.equal(bridge.pendingPermissionRequests().length, 1);
    bridge.cancel(session.sessionId);
    assert.equal(bridge.pendingPermissionRequests().length, 0);
  });

  const result = await bridge.request("session/prompt", {
    sessionId: session.sessionId,
    prompt: [{ type: "text", text: "run and cancel" }]
  });
  assert.equal(result.stopReason, "cancelled");
  assert.equal(bridge.pendingPermissionRequests().length, 0);
  assert.deepEqual(captured[0]?.result, { outcome: { outcome: "cancelled" } });

  bridge.close();
});

test("Devin bridge clears pending permissions on offline/exit and allows subsequent requests", async () => {
  const seen = [];
  const bridge = new DevinBridge({
    bin: "fake-devin",
    cwd: "/workspace",
    prepareCli: readyCli,
    runAuthStatus: loggedInAuth,
    permissionTimeoutMs: 5_000,
    spawnImpl: () => standardFake(seen)
  });

  // Simulate an unresolved permission request while connected.
  const permPromise = bridge.handleClientRequest({
    method: "session/request_permission",
    params: {
      sessionId: "s-1",
      toolCall: { title: "Run shell", kind: "execute" },
      options: [{ kind: "allow_once", optionId: "once-1" }]
    }
  });
  assert.equal(bridge.pendingPermissionRequests().length, 1);

  // Adapter goes offline (abnormal exit / disconnect).
  bridge.adapter.emit("offline", { code: 1, signal: null });
  const outcome = await permPromise;
  assert.deepEqual(outcome, { outcome: { outcome: "cancelled" } });
  assert.equal(bridge.pendingPermissionRequests().length, 0);
  assert.equal(bridge.serverInfo, null);

  // Bridge can still be reused for a new session after offline.
  const session = await bridge.request("session/new", { cwd: "/workspace", mcpServers: [] });
  assert.equal(session.sessionId, "happy-path words");
  bridge.close();
});

test("Devin bridge cancel clears only the target session pending permissions", async () => {
  const sent = [];
  const bridge = new DevinBridge({
    bin: "fake-devin",
    cwd: "/workspace",
    prepareCli: readyCli,
    runAuthStatus: loggedInAuth,
    permissionTimeoutMs: 5_000,
    spawnImpl: () => standardFake(sent)
  });
  await bridge.connect();

  const p1 = bridge.handleClientRequest({
    method: "session/request_permission",
    params: { sessionId: "s-a", toolCall: { title: "A" }, options: [{ kind: "allow_once", optionId: "o-a" }] }
  });
  const p2 = bridge.handleClientRequest({
    method: "session/request_permission",
    params: { sessionId: "s-b", toolCall: { title: "B" }, options: [{ kind: "allow_once", optionId: "o-b" }] }
  });
  assert.equal(bridge.pendingPermissionRequests().length, 2);

  await bridge.cancel("s-a");
  assert.deepEqual(await p1, { outcome: { outcome: "cancelled" } });
  assert.equal(bridge.pendingPermissionRequests().length, 1);
  assert.equal(bridge.pendingPermissionRequests()[0].sessionId, "s-b");
  assert.ok(sent.some(m => m.method === "session/cancel" && m.params?.sessionId === "s-a"));

  bridge.close();
  assert.deepEqual(await p2, { outcome: { outcome: "cancelled" } });
  assert.equal(bridge.pendingPermissionRequests().length, 0);
});
