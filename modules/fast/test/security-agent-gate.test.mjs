import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { assertDefenseAllows, createDefenseGate, defenseGateFromEnv, FAST_AGENT_PRINCIPAL } from "../server/security-agent-gate.mjs";

const TOKEN = "k".repeat(32);

async function agent(handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, server };
}

test("no agent configured leaves FAST unchanged", async () => {
  assert.equal(await defenseGateFromEnv({}), null);
  await assertDefenseAllows(null, FAST_AGENT_PRINCIPAL, "tool_execution");
});

test("relays the agent decision as a 403 error", async t => {
  let seen;
  const { url, server } = await agent((request, response) => {
    seen = request;
    response.writeHead(403);
    response.end(JSON.stringify({ allowed: false, reason: "stop_agent is active" }));
  });
  t.after(() => server.close());
  const gate = createDefenseGate({ url, token: TOKEN });
  await assert.rejects(assertDefenseAllows(gate, FAST_AGENT_PRINCIPAL, "tool_execution"), error => {
    assert.equal(error.statusCode, 403);
    assert.equal(error.status, 403);
    assert.equal(error.code, "DEVMOTER_SECURITY_BLOCKED");
    assert.match(error.message, /stop_agent is active/);
    return true;
  });
  assert.equal(seen.headers.authorization, `Bearer ${TOKEN}`);
  const query = new URL(seen.url, "http://x").searchParams;
  assert.deepEqual([query.get("principal"), query.get("op")], [FAST_AGENT_PRINCIPAL, "tool_execution"]);
});

test("an unusable agent denies everything except reads", async t => {
  const { url, server } = await agent((_request, response) => {
    response.writeHead(200);
    response.end(JSON.stringify({ allowed: false }));
  });
  const hang = await agent(() => {});
  t.after(() => {
    server.close();
    hang.server.closeAllConnections();
    hang.server.close();
  });
  for (const gate of [
    createDefenseGate({ url, token: TOKEN }),
    createDefenseGate({ url: "http://127.0.0.1:1", token: TOKEN }),
    createDefenseGate({ url, token: "" }),
    createDefenseGate({ url: "http://example.com", token: TOKEN }),
    createDefenseGate({ url: "not a url", token: TOKEN }),
    createDefenseGate({ url: hang.url, token: TOKEN, timeoutMs: 100 })
  ]) {
    assert.equal((await gate.check(FAST_AGENT_PRINCIPAL, "tool_execution")).allowed, false);
    assert.equal((await gate.check(FAST_AGENT_PRINCIPAL, "read")).allowed, true);
  }
});
