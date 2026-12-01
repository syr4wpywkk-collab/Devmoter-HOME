import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import { WebSocket } from "ws";
import { bindBrowserViewer, BROWSER_PROTOCOL, createBrowserSocketTickets, installBrowserWebSocketEndpoint } from "../server/browser-websocket.mjs";

const tick = () => new Promise(resolve => setImmediate(resolve));
const sessionId = "11111111-2222-4333-8444-555555555555";

function fakeSocket() {
  const socket = new EventEmitter();
  socket.OPEN = 1;
  socket.readyState = 1;
  socket.sent = [];
  socket.send = value => socket.sent.push(JSON.parse(value));
  socket.close = () => { socket.readyState = 3; socket.emit("close"); };
  socket.terminate = socket.close;
  return socket;
}

function act(socket, id, action = { type: "click", x: 1, y: 1 }) {
  socket.emit("message", Buffer.from(JSON.stringify({ t: "act", id, generation: 1, action })), false);
}

test("synchronous manager errors and rejected audit promises do not escape viewer", async () => {
  const socket = fakeSocket();
  let detached = 0, calls = 0;
  bindBrowserViewer(socket, {
    attachViewer: () => ({ ack() {}, detach() { detached++; } }),
    act() { calls++; throw Object.assign(new Error("fixture"), { code: "action_failed" }); }
  }, { sessionId, deviceId: "fixture" }, { audit: { record: async () => { throw new Error("fixture"); } } });
  act(socket, 1);
  act(socket, 2, { type: {} });
  await tick();
  assert.equal(calls, 1);
  assert.ok(socket.sent.some(message => message.id === 1 && message.error === "action_failed"));
  assert.ok(socket.sent.some(message => message.id === 2 && message.error === "invalid_action"));
  socket.emit("error", new Error("early disconnect"));
  socket.emit("close");
  assert.equal(detached, 1);
});

test("pending actions are bounded per viewer and closed viewers cannot start queued actions", async () => {
  const socket = fakeSocket();
  let calls = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  bindBrowserViewer(socket, {
    attachViewer: () => ({ ack() {}, detach() {} }),
    async act() { calls++; await gate; return { ok: true }; }
  }, { sessionId, deviceId: "fixture" });
  for (let id = 0; id < 33; id++) act(socket, id);
  await tick();
  assert.equal(calls, 32);
  assert.ok(socket.sent.some(message => message.error === "too_many_actions"));
  socket.close();
  act(socket, 99);
  release();
  await tick();
  assert.equal(calls, 32);
});

async function upgradeFixture(t, isDeviceActive) {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const tickets = createBrowserSocketTickets();
  const state = { accesses: 0 };
  const endpoint = installBrowserWebSocketEndpoint(server, {
    get() { state.accesses++; throw new Error("unexpected session access"); }
  }, tickets, { trustedProxies: [], isDeviceActive, upgradeTimeoutMs: 30 });
  t.after(() => { endpoint.close(); server.close(); });
  const connect = () => new Promise(resolve => {
    const ticket = tickets.issue({ sessionId, deviceId: "fixture", origin, generation: 1 }).ticket;
    const client = new WebSocket(origin.replace("http:", "ws:") + `/api/browser/sessions/${sessionId}/socket`, [BROWSER_PROTOCOL, `devmoter-ticket.${ticket}`], { origin });
    client.on("unexpected-response", (_req, res) => { res.resume(); client.terminate(); resolve(res.statusCode); });
    client.on("error", () => resolve(0));
    client.on("open", () => { client.close(); resolve(101); });
  });
  return { connect, state };
}

test("synchronous authentication failure is rejected and the server remains usable", async t => {
  const { connect, state } = await upgradeFixture(t, () => { throw new Error("fixture"); });
  assert.equal(await connect(), 403);
  assert.equal(await connect(), 403);
  assert.equal(state.accesses, 0);
});

test("a hanging device check times out; late completion cannot upgrade", async t => {
  let release;
  const { connect, state } = await upgradeFixture(t, () => new Promise(resolve => { release = resolve; }));
  assert.equal(await connect(), 503);
  release(true);
  await tick();
  assert.equal(state.accesses, 0);
});
