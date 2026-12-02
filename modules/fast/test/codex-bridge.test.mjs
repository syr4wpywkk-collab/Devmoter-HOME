import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { CodexBridge } from "../server/codex-bridge.mjs";

function fakeChild() {
  const child = new PassThrough();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => true;
  return child;
}

const readyCli = async () => ({ resolvedPath: "codex" });

test("Codex bridge reports a missing CLI before spawn", async () => {
  let spawned = false;
  const bridge = new CodexBridge({
    prepareCli: async () => {
      const error = new Error("codex が見つからないよ。入れ方: npm install -g @openai/codex");
      error.code = "not_installed";
      throw error;
    },
    spawnImpl: () => {
      spawned = true;
      return fakeChild();
    }
  });
  await assert.rejects(bridge.start(), /見つからないよ/);
  assert.equal(spawned, false);
  const health = await bridge.health();
  assert.equal(health.online, false);
  assert.equal(health.code, "not_installed");
});

test("Codex bridge rejects an unanswered RPC on timeout", async () => {
  const bridge = new CodexBridge({ prepareCli: readyCli, spawnImpl: fakeChild });
  const child = fakeChild();
  bridge.child = child;
  await assert.rejects(bridge.request("thread/list", {}, { skipStart: true, timeoutMs: 5 }), /RPC timeout/);
});

test("Codex bridge rejects pending requests when the CLI exits non-zero", async () => {
  const child = fakeChild();
  const bridge = new CodexBridge({ prepareCli: readyCli, spawnImpl: () => {
    queueMicrotask(() => child.emit("exit", 7, null));
    return child;
  }});
  await assert.rejects(bridge.start(), /exited \(code=7/);
  assert.equal(bridge.ready, false);
});

test("Codex bridge clears pending state on exit and supports reconnect", async () => {
  const children = [];
  const bridge = new CodexBridge({
    prepareCli: readyCli,
    spawnImpl: () => {
      const child = fakeChild();
      children.push(child);
      child.stdin.on("data", chunk => {
        for (const line of chunk.toString().split("\n").filter(Boolean)) {
          const msg = JSON.parse(line);
          if (msg.method === "initialize") {
            child.stdout.write(`${JSON.stringify({ id: msg.id, result: { session: children.length } })}\n`);
          }
        }
      });
      return child;
    }
  });

  const firstInfo = await bridge.start();
  assert.deepEqual(firstInfo, { session: 1 });
  assert.equal(bridge.ready, true);

  children[0].stdout.write(`${JSON.stringify({ id: 99, method: "item/commandExecution/requestApproval", params: {} })}\n`);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(bridge.serverRequests.size, 1);

  const pendingReq = bridge.request("thread/list", {}, { timeoutMs: 1000 });
  queueMicrotask(() => children[0].emit("exit", 1, null));
  await assert.rejects(pendingReq, /exited \(code=1/);
  assert.equal(bridge.ready, false);
  assert.equal(bridge.pending.size, 0);
  assert.equal(bridge.serverRequests.size, 0);

  const secondInfo = await bridge.start();
  assert.deepEqual(secondInfo, { session: 2 });
  assert.equal(bridge.ready, true);
});

test("Codex bridge handles delayed interrupt response and out-of-order notifications", async () => {
  const child = fakeChild();
  const written = [];
  child.stdin.on("data", chunk => {
    for (const line of chunk.toString("utf8").split("\n")) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      written.push(msg);
      if (msg.method === "initialize") {
        queueMicrotask(() => {
          child.stdout.write(`${JSON.stringify({ id: msg.id, result: { server: "mock" } })}\n`);
        });
      } else if (msg.method === "turn/start") {
        queueMicrotask(() => {
          child.stdout.write(`${JSON.stringify({ id: msg.id, result: { turnId: "t1", status: "running" } })}\n`);
        });
      } else if (msg.method === "turn/interrupt") {
        // Out-of-order: notification arrives before the delayed interrupt RPC response
        queueMicrotask(() => {
          child.stdout.write(`${JSON.stringify({ method: "turn/completed", params: { turnId: "t1", status: "interrupted" } })}\n`);
          setTimeout(() => {
            child.stdout.write(`${JSON.stringify({ id: msg.id, result: { ok: true } })}\n`);
          }, 15);
        });
      }
    }
  });

  const bridge = new CodexBridge({ prepareCli: readyCli, spawnImpl: () => child });
  await bridge.start();

  const notifications = [];
  bridge.on("notification", n => notifications.push(n));

  const startRes = await bridge.request("turn/start", { threadId: "th1" });
  assert.equal(startRes.turnId, "t1");

  const interruptRes = await bridge.request("turn/interrupt", { turnId: "t1" });
  assert.equal(interruptRes.ok, true);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].method, "turn/completed");
  assert.equal(notifications[0].params.status, "interrupted");
  assert.equal(bridge.pending.size, 0);
  bridge.readline?.close();
});

test("Codex bridge rejects pending turns on exit and restarts cleanly without double-execution", async () => {
  const children = [];
  const writtenByChild = [];

  const bridge = new CodexBridge({
    prepareCli: readyCli,
    spawnImpl: () => {
      const child = fakeChild();
      const idx = children.length;
      children.push(child);
      writtenByChild.push([]);
      child.stdin.on("data", chunk => {
        for (const line of chunk.toString("utf8").split("\n")) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line);
          writtenByChild[idx].push(msg);
          if (msg.method === "initialize") {
            queueMicrotask(() => {
              child.stdout.write(`${JSON.stringify({ id: msg.id, result: { server: `mock-${idx}` } })}\n`);
            });
          } else if (msg.method === "turn/start" && idx === 1) {
            queueMicrotask(() => {
              child.stdout.write(`${JSON.stringify({ id: msg.id, result: { turnId: "t2", status: "running" } })}\n`);
            });
          }
        }
      });
      return child;
    }
  });

  await bridge.start();
  assert.equal(bridge.ready, true);

  let offlineCount = 0;
  bridge.on("offline", () => { offlineCount += 1; });

  const pendingTurn = bridge.request("turn/start", { threadId: "th1" });
  // Let request() finish registering the pending entry before the exit lands.
  // A real process exit is delivered as a macrotask and cannot interleave
  // into request()'s microtask chain, so the fake must wait for the write.
  for (let i = 0; i < 50 && !writtenByChild[0].some(msg => msg.method === "turn/start"); i += 1) {
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.ok(writtenByChild[0].some(msg => msg.method === "turn/start"), "turn/start was written before exit");
  children[0].emit("exit", 1, null);
  children[0].stdout.end();

  await assert.rejects(pendingTurn, /exited \(code=1/);
  assert.equal(bridge.ready, false);
  assert.equal(offlineCount, 1);
  assert.equal(bridge.pending.size, 0);

  // Restart spawns a new child and does not replay the old turn/start
  const info = await bridge.start();
  assert.equal(info.server, "mock-1");
  assert.equal(bridge.ready, true);

  const res = await bridge.request("turn/start", { threadId: "th2" });
  assert.equal(res.turnId, "t2");
  const child1TurnStarts = writtenByChild[1].filter(m => m.method === "turn/start");
  assert.equal(child1TurnStarts.length, 1);
  assert.equal(child1TurnStarts[0].params.threadId, "th2");
  bridge.readline?.close();
});
