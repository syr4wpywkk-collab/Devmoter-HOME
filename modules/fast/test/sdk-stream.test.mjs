import test from "node:test";
import assert from "node:assert/strict";
import { DevMoterClient, DevMoterError } from "../sdk/index.mjs";

function createMockStream(chunks, { onCancel } = {}) {
  const encoder = new TextEncoder();
  let index = 0;
  let cancelCalled = 0;
  let releaseLockCalled = 0;
  let locked = false;

  const reader = {
    async read() {
      if (index >= chunks.length) {
        return { done: true, value: undefined };
      }
      const next = chunks[index++];
      if (next instanceof Error) {
        throw next;
      }
      if (typeof next === "function") {
        return next();
      }
      return { done: false, value: encoder.encode(next) };
    },
    async cancel(reason) {
      cancelCalled += 1;
      if (onCancel) await onCancel(reason);
    },
    releaseLock() {
      releaseLockCalled += 1;
      locked = false;
    }
  };

  return {
    body: {
      getReader() {
        locked = true;
        return reader;
      }
    },
    stats() {
      return { cancelCalled, releaseLockCalled, locked };
    }
  };
}

test("streamTask normal completion yields events and releases lock without cancel", async () => {
  const mock = createMockStream([
    '{"type":"start","data":{"id":"1"}}\n',
    '{"type":"done","data":{"ok":true}}\n'
  ]);
  const client = new DevMoterClient({
    fetchImpl: async () => new Response(null, { status: 200 })
  });
  client.fetchImpl = async () => ({
    ok: true,
    status: 200,
    body: mock.body
  });

  const events = [];
  for await (const event of client.streamTask({ project: "p", agent: "a", task: "t" })) {
    events.push(event);
  }

  assert.deepEqual(events, [
    { type: "start", data: { id: "1" } },
    { type: "done", data: { ok: true } }
  ]);
  const stats = mock.stats();
  assert.equal(stats.cancelCalled, 0);
  assert.equal(stats.releaseLockCalled, 1);
  assert.equal(stats.locked, false);
});

test("streamTask early break cancels reader and releases lock", async () => {
  const mock = createMockStream([
    '{"type":"start"}\n',
    '{"type":"chunk","text":"more"}\n'
  ]);
  const client = new DevMoterClient({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      body: mock.body
    })
  });

  const events = [];
  for await (const event of client.streamTask({ project: "p", agent: "a", task: "t" })) {
    events.push(event);
    break;
  }

  assert.deepEqual(events, [{ type: "start" }]);
  const stats = mock.stats();
  assert.equal(stats.cancelCalled, 1);
  assert.equal(stats.releaseLockCalled, 1);
  assert.equal(stats.locked, false);
});

test("streamTask wraps reader.read() error (including AbortSignal) in DevMoterError and releases lock", async () => {
  const controller = new AbortController();
  const mock = createMockStream([
    '{"type":"start"}\n',
    () => {
      controller.abort(new Error("aborted"));
      const err = new Error("The operation was aborted");
      err.name = "AbortError";
      throw err;
    }
  ]);
  const client = new DevMoterClient({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      body: mock.body
    })
  });

  await assert.rejects(
    async () => {
      for await (const _ of client.streamTask(
        { project: "p", agent: "a", task: "t" },
        { signal: controller.signal }
      )) {
        // consume
      }
    },
    (err) => err instanceof DevMoterError && err.code === "network_error"
  );

  const stats = mock.stats();
  assert.equal(stats.cancelCalled, 1);
  assert.equal(stats.releaseLockCalled, 1);
  assert.equal(stats.locked, false);
});

test("streamTask invalid JSON throws invalid_stream_event and cancels/releases reader", async () => {
  const mock = createMockStream([
    '{"type":"start"}\n',
    'not-json\n'
  ]);
  const client = new DevMoterClient({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      body: mock.body
    })
  });

  await assert.rejects(
    async () => {
      for await (const _ of client.streamTask({ project: "p", agent: "a", task: "t" })) {
        // consume
      }
    },
    (err) => err instanceof DevMoterError && err.code === "invalid_stream_event"
  );

  const stats = mock.stats();
  assert.equal(stats.cancelCalled, 1);
  assert.equal(stats.releaseLockCalled, 1);
  assert.equal(stats.locked, false);
});

test("request wraps response.text() failure in DevMoterError(network_error)", async () => {
  const client = new DevMoterClient({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async text() {
        throw new Error("stream read failed");
      }
    })
  });

  await assert.rejects(
    () => client.health(),
    (err) => err instanceof DevMoterError && err.code === "network_error" && err.message === "stream read failed"
  );
});
