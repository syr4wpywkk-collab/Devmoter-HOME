// Run only inside the isolated Rust integration fixture. No production credentials or model.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHomeAuth, SESSION_COOKIE, DEVICE_COOKIE } from "../../apps/home/server/home-auth.ts";
import { handleFastChatRead, handleFastChatSend, handleFastChatInterrupt, handleFastChatDecline, handleFastChatAccept } from "../../apps/home/server/fast-chat-read.ts";
import { createDefenseGate, assertDefenseAllows, FAST_AGENT_PRINCIPAL } from "../../modules/fast/server/security-agent-gate.mjs";
import { createHomeIntegrationAuth } from "../../modules/fast/server/home-integration.mjs";
import { readDelegatedThread } from "../../modules/fast/server/home-chat-read.mjs";
import { prepareDelegatedSend, claimSend } from "../../modules/fast/server/home-chat-send.mjs";
import { interruptDelegatedTurn } from "../../modules/fast/server/home-chat-interrupt.mjs";
import { projectPendingApprovals, declineDelegatedApproval, acceptDelegatedApproval } from "../../modules/fast/server/home-chat-approval.mjs";
import { createSafetyService } from "../../modules/fast/server/safety.mjs";

const agentUrl = process.env.CHAT_TEST_AGENT_URL;
const ownerFile = process.env.CHAT_TEST_OWNER_FILE;
const homeFile = process.env.CHAT_TEST_HOME_FILE;
const token = process.env.CHAT_TEST_FAST_TOKEN;
const cookie = process.env.CHAT_TEST_COOKIE;
const device = process.env.CHAT_TEST_DEVICE;
assert.ok(agentUrl && ownerFile && homeFile && token && cookie && device, "isolated test fixture required");
assert.match(agentUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
const root = await mkdtemp(join(tmpdir(), "devmoter-chat-e2e-"));
const gate = createDefenseGate({ url: agentUrl, token, timeoutMs: 3000 });
const service = createHomeIntegrationAuth({ securityAgentGate: gate });
const safety = createSafetyService({ permissionFile: join(root, "test-permissions.json") });
const threadId = "thread-1";
const turnId = "turn-1";
let thread = { id: threadId, status: { type: "idle" }, turns: [] };
const requests = new Map();
let dispatches = 0;
const decisions = [];
const authorize = owner => owner === "owner";
const readThread = async id => id === threadId ? { thread } : { thread: null };
const sendJson = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
};
const parse = async req => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
};
const check = () => assertDefenseAllows(gate, FAST_AGENT_PRINCIPAL, "tool_execution");
const fastServer = createServer(async (req, res) => {
  try {
    const auth = await service.authenticate(req);
    if (!auth.ok) { sendJson(res, auth.status, { error: "service-denied" }); return; }
    assert.equal(req.headers.cookie, undefined);
    assert.equal(req.headers["x-devmoter-session"], undefined);
    const p = await parse(req);
    let result;
    switch (req.url) {
      case "/v1/home/chat/read":
        result = await readDelegatedThread(p, { authorize: async v => authorize(await gate.redeemChatRead(v.ticket, v.threadId)), readThread });
        if (result.status === 200) result.body.approvals = projectPendingApprovals(requests, threadId, result.body.execution.turnId, String, safety, true);
        break;
      case "/v1/home/chat/send": {
        const prepared = await prepareDelegatedSend(p, {
          authorize: async (v, digest) => { const owner = await gate.redeemChatSend(v.ticket, v.threadId, v.requestId, digest); return authorize(owner) ? owner : null; },
          checkExecution: check,
          claim: (...args) => claimSend(join(root, "claims"), ...args)
        });
        if (!prepared.payload) { result = prepared; break; }
        dispatches++;
        thread = { id: threadId, status: { type: "active" }, turns: [{ id: turnId, status: "inProgress", items: [{ type: "userMessage", content: [{ type: "text", text: prepared.payload.params.input[0].text }] }] }] };
        result = { status: 200, body: { version: 1, backend: "codex", accepted: true, turnId } };
        break;
      }
      case "/v1/home/chat/interrupt":
        result = await interruptDelegatedTurn(p, {
          authorize: async v => authorize(await gate.redeemChatInterrupt(v.ticket, v.threadId, v.turnId)),
          readThread,
          interrupt: async (id, turn) => { assert.equal(id, threadId); assert.equal(turn, turnId); thread.status = { type: "idle" }; thread.turns[0].status = "interrupted"; }
        });
        break;
      case "/v1/home/chat/decline":
        result = await declineDelegatedApproval(p, {
          authorize: async v => authorize(await gate.redeemChatDecline(v.ticket, v.threadId, v.turnId, v.approvalId)),
          requests, decline: (id, decision) => { decisions.push(decision); requests.delete(String(id)); }
        });
        break;
      case "/v1/home/chat/accept":
        result = await acceptDelegatedApproval(p, {
          authorize: async v => authorize(await gate.redeemChatAccept(v.ticket, v.threadId, v.turnId, v.approvalId)),
          requests, safety, redact: String, checkExecution: check,
          accept: (id, decision) => { decisions.push(decision); requests.delete(String(id)); }
        });
        break;
      default: result = { status: 404, body: {} };
    }
    sendJson(res, result.status, result.body);
  } catch { sendJson(res, 500, { error: "fixture-failure" }); }
});
const listen = async server => {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return "http://127.0.0.1:" + server.address().port;
};
const close = async server => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
};
let homeServer;
try {
  const fastUrl = await listen(fastServer);
  const env = {
    DEVMOTER_HOME_AUTH: "required", DEVMOTER_HOME_SECURITY_URL: agentUrl, DEVMOTER_HOME_SECURITY_TOKEN_FILE: ownerFile,
    DEVMOTER_HOME_SERVICE_TOKEN_FILE: homeFile, DEVMOTER_HOME_FAST_URL: fastUrl,
    DEVMOTER_HOME_FAST_CHAT: "1", DEVMOTER_HOME_FAST_SEND: "1", DEVMOTER_HOME_FAST_INTERRUPT: "1",
    DEVMOTER_HOME_FAST_DECLINE: "1", DEVMOTER_HOME_FAST_ACCEPT: "1"
  };
  const auth = createHomeAuth(env);
  const routes = new Map([["read", handleFastChatRead], ["send", handleFastChatSend], ["interrupt", handleFastChatInterrupt], ["decline", handleFastChatDecline], ["accept", handleFastChatAccept]]);
  homeServer = createServer((req, res) => {
    const handler = routes.get(req.url?.split("/").at(-1));
    if (!handler) { sendJson(res, 404, {}); return; }
    void handler(req, res, auth, env).catch(() => sendJson(res, 500, {}));
  });
  const origin = await listen(homeServer);
  const common = { version: 1, backend: "codex", threadId };
  const read = { ...common, action: "read-thread" };
  const send = { ...common, action: "send-message", requestId: "request-1", text: "test only" };
  const call = async (route, payload, options = {}) => {
    const res = await fetch(origin + "/api/home/v1/workspaces/fast/chat/" + route, {
      method: "POST", headers: { origin: options.origin ?? origin, "content-type": "application/json",
        ...(options.noCookie ? {} : { cookie: SESSION_COOKIE + "=" + cookie + "; " + DEVICE_COOKIE + "=" + device }) },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(10000)
    });
    const value = await res.json();
    const serialized = JSON.stringify(value);
    assert.ok(!serialized.includes("dsachat_") && !serialized.includes("dsasess_") && !serialized.includes("dsasvc_"), "credential must not reach browser");
    return { status: res.status, value };
  };
  assert.equal((await call("read", read, { noCookie: true })).status, 401);
  assert.equal((await call("send", send, { origin: "https://foreign.invalid" })).status, 403);
  assert.equal((await call("read", read)).status, 200);
  assert.equal((await call("send", send)).status, 200);
  assert.equal((await call("send", send)).status, 409);
  assert.equal(dispatches, 1);
  const approval = id => ({ id, method: "item/commandExecution/requestApproval", params: { threadId, turnId, itemId: "item-" + id, command: id === 1 ? "npm test" : "npm run check", cwd: "/workspace/project", reason: "test fixture" } });
  requests.set("1", approval(1));
  thread.status = { type: "active", activeFlags: ["waitingOnApproval"] };
  let history = await call("read", read);
  assert.equal(history.status, 200);
  assert.equal(history.value.execution.state, "waiting_for_approval");
  assert.equal(history.value.approvals.length, 1);
  const first = history.value.approvals[0];
  assert.equal((await call("decline", { ...common, action: "decline-approval", turnId, approvalId: first.approvalId })).status, 200);
  requests.set("2", approval(2));
  history = await call("read", read);
  const second = history.value.approvals[0];
  assert.equal(second.review.command, "npm run check");
  assert.equal((await call("accept", { ...common, action: "accept-approval", turnId, approvalId: second.approvalId })).status, 200);
  assert.deepEqual(decisions, ["decline", "accept"]);
  assert.equal((await call("interrupt", { ...common, action: "interrupt-turn", turnId })).status, 200);
  assert.equal((await call("read", read)).value.execution.state, "interrupted");
  const api = (await readFile(ownerFile, "utf8")).trim();
  const logout = await fetch(agentUrl + "/v1/auth/logout", { method: "POST", headers: {
    authorization: "Bearer " + api, "x-devmoter-session": cookie, "x-devmoter-device": device, "content-type": "application/json"
  }, body: "{}" });
  assert.equal(logout.status, 200);
  assert.equal((await call("read", read)).status, 401);
  assert.equal((await call("send", { ...send, requestId: "request-2" })).status, 401);
  assert.equal(dispatches, 1);
  console.log("HOME / FAST adapter / Security Agent HTTP integration passed (mock Codex; no real execution)");
} finally {
  if (homeServer) await close(homeServer);
  await close(fastServer);
  await rm(root, { recursive: true, force: true });
}
