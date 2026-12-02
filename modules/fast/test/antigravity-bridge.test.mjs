import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { AcpAdapter } from "../server/acp-adapter.mjs";
import { AntigravityBridge, antigravityPermissionHandler } from "../server/antigravity-bridge.mjs";

function fixture() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.kill = () => { child.killed = true; return true; };
  const seen = [];
  let promptId;
  let env;
  function reply(message) { child.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n"); }
  let buffer = "";
  child.stdin.on("data", chunk => {
    buffer += chunk.toString("utf8");
    let end;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (!line) continue;
      const m = JSON.parse(line);
      seen.push(m);
      if (m.method === "initialize") reply({ id: m.id, result: { protocolVersion: 1 } });
      if (m.method === "session/new") reply({ id: m.id, result: { sessionId: "fixture-session" } });
      if (m.method === "session/prompt") promptId = m.id;
    }
  });
  const adapter = new AcpAdapter({
    command: "fixture-acp",
    baseEnv: { PATH: "/fixture", HOME: "/fixture", SECRET_TEST_VALUE: "not inherited" },
    spawnImpl: (_command, _args, options) => { env = options.env; return child; }
  });
  const bridge = new AntigravityBridge({ adapter });
  return {
    bridge, child, seen, reply, get env() { return env; },
    complete(stopReason) { reply({ id: promptId, result: { stopReason } }); },
    chunk(text, sessionId = "fixture-session") {
      reply({ method: "session/update", params: { sessionId, update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text }
      } } });
    }
  };
}

const tick = () => new Promise(resolve => setImmediate(resolve));

test("port requires an explicit transport and denies implicit permissions", () => {
  assert.throws(() => new AntigravityBridge(), /explicit ACP/);
  assert.deepEqual(antigravityPermissionHandler({ method: "session/request_permission" }),
    { outcome: { outcome: "cancelled" } });
  assert.equal(antigravityPermissionHandler({ method: "fs/write_text_file" }), undefined);
});

test("ACP lifecycle uses the existing adapter and does not inherit arbitrary secrets", async t => {
  const f = fixture();
  t.after(() => f.bridge.close());
  await assert.rejects(f.bridge.start({ cwd: "relative" }), /absolute/);
  assert.equal((await f.bridge.start({ cwd: "/fixture/project" })).phase, "ready");
  assert.equal(f.env.SECRET_TEST_VALUE, undefined);
  assert.equal(f.seen[0].params.clientCapabilities.terminal, false);
  assert.deepEqual(f.seen[1].params.mcpServers, []);
  assert.equal(Object.hasOwn(f.bridge.snapshot(), "sessionId"), false);
  await assert.rejects(f.bridge.send(""), /Invalid prompt/);
  const run = f.bridge.send("fixture prompt");
  await tick();
  await assert.rejects(f.bridge.send("duplicate"), /not ready/);
  f.chunk("wrong", "other-session");
  f.chunk("hello");
  f.complete("end_turn");
  assert.deepEqual((await run).text, "hello");
  assert.equal(f.bridge.snapshot().phase, "completed");
});

test("interrupt remains cancelling until upstream confirms; permission requests fail closed", async t => {
  const f = fixture();
  t.after(() => f.bridge.close());
  await f.bridge.start({ cwd: "/fixture/project" });
  const run = f.bridge.send("fixture");
  await tick();
  f.reply({ id: "approval", method: "session/request_permission", params: {
    sessionId: "fixture-session", options: [{ optionId: "allow", kind: "allow_always" }]
  } });
  await tick();
  assert.deepEqual(f.seen.find(m => m.id === "approval").result, { outcome: { outcome: "cancelled" } });
  assert.equal((await f.bridge.interrupt()).phase, "cancelling");
  assert.equal(f.seen.at(-1).method, "session/cancel");
  f.complete("cancelled");
  assert.equal((await run).phase, "cancelled");
});

test("response storage is bounded and unknown stop reasons are not success", async t => {
  const f = fixture();
  t.after(() => f.bridge.close());
  await f.bridge.start({ cwd: "/fixture/project" });
  const run = f.bridge.send("fixture");
  await tick();
  f.chunk("x".repeat(70000));
  assert.equal(f.bridge.snapshot().text.length, 65536);
  assert.equal(f.bridge.snapshot().truncated, true);
  f.complete("unknown");
  assert.equal((await run).phase, "failed");
  assert.equal(f.child.killed, true);
});

test("close detaches listeners, terminates transport, and ignores late messages", async () => {
  const f = fixture();
  await f.bridge.start({ cwd: "/fixture/project" });
  const run = f.bridge.send("fixture");
  await tick();
  f.bridge.close();
  await assert.rejects(run, /prompt failed/);
  assert.equal(f.child.killed, true);
  assert.equal(f.bridge.snapshot().phase, "closed");
  assert.equal(f.bridge.snapshot().text, "");
});
