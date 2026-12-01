import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { formatSseEvent, createSseSession } from "../server/sse-session.mjs";
import { AGENT_RUN_EVENT_TYPES, createAgentRunEventStream } from "../server/agent-run-events.mjs";

function createMockReqRes() {
  const req = new EventEmitter();
  const res = new EventEmitter();
  res.headers = null;
  res.statusCode = null;
  res.chunks = [];
  res.ended = false;
  res.writeHead = (status, headers) => {
    res.statusCode = status;
    res.headers = headers;
  };
  res.write = (chunk) => {
    res.chunks.push(String(chunk));
    return true;
  };
  res.end = () => {
    res.ended = true;
  };
  return { req, res };
}

test("formatSseEvent formats event, id, retry, and multi-line data", () => {
  const frame = formatSseEvent({
    id: "42",
    event: "state",
    retry: 3000,
    data: "line1\nline2"
  });
  assert.equal(frame, "id: 42\nevent: state\nretry: 3000\ndata: line1\ndata: line2\n\n");
});

test("createSseSession writes headers, sends events, and cleans up on close", () => {
  const { req, res } = createMockReqRes();
  let cleanupCalled = 0;
  const session = createSseSession(req, res, { heartbeatMs: 0 });
  session.onClose(() => {
    cleanupCalled += 1;
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["content-type"], "text/event-stream; charset=utf-8");
  assert.equal(session.send("ping", { ok: true }), true);
  assert.match(res.chunks[0], /event: ping\ndata: \{"ok":true\}\n\n/);

  req.emit("close");
  assert.equal(session.isClosed(), true);
  assert.equal(res.ended, true);
  assert.equal(cleanupCalled, 1);
  assert.equal(session.send("ping", { ok: false }), false);
});

test("createAgentRunEventStream sends initial state and forwards updates", async () => {
  const { req, res } = createMockReqRes();
  const session = createSseSession(req, res, { heartbeatMs: 0 });
  const listeners = new Set();
  const service = {
    async list() {
      return [{ id: "run-1", status: "running" }];
    },
    subscribe(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    }
  };

  const stop = await createAgentRunEventStream({ session, service });
  assert.equal(res.chunks.length, 1);
  assert.match(res.chunks[0], new RegExp(`event: ${AGENT_RUN_EVENT_TYPES.STATE}`));

  for (const cb of listeners) {
    cb([{ id: "run-1", status: "completed" }]);
  }
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(res.chunks.length, 2);
  assert.match(res.chunks[1], /"completed"/);

  stop();
  assert.equal(listeners.size, 0);
  assert.equal(session.isClosed(), true);
});

test("createAgentRunEventStream fails closed when verifyAccess returns false", async () => {
  const { req, res } = createMockReqRes();
  const session = createSseSession(req, res, { heartbeatMs: 0 });
  let listCalled = false;
  const service = {
    async list() {
      listCalled = true;
      return [];
    }
  };

  await createAgentRunEventStream({
    session,
    service,
    verifyAccess: async () => false
  });

  assert.equal(listCalled, false);
  assert.equal(session.isClosed(), true);
});
