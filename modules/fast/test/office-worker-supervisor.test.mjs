import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createOfficeWorkerSupervisor, OfficeWorkerError } from "../server/office/worker-supervisor.mjs";

const ECHO_WORKER = `
  const { parentPort, workerData } = require("node:worker_threads");
  parentPort.postMessage({ ok: true, result: { echo: workerData, envKeys: Object.keys(process.env) } });
`;

const SLEEP_WORKER = `
  const { parentPort } = require("node:worker_threads");
  setTimeout(() => parentPort.postMessage({ ok: true, result: "done" }), 5000);
`;

const CRASH_WORKER = `
  throw new Error("boom");
`;

describe("createOfficeWorkerSupervisor", () => {
  it("runs isolated worker with empty env and returns result", async () => {
    const supervisor = createOfficeWorkerSupervisor();
    try {
      const res = await supervisor.run(ECHO_WORKER, { hello: "office" });
      assert.deepEqual(res.echo, { hello: "office" });
      assert.deepEqual(res.envKeys, []);
    } finally {
      await supervisor.shutdown();
    }
  });

  it("terminates worker on timeout and keeps supervisor operational", async () => {
    const supervisor = createOfficeWorkerSupervisor({ limits: { timeoutMs: 100 } });
    try {
      await assert.rejects(
        () => supervisor.run(SLEEP_WORKER, {}),
        (err) => err instanceof OfficeWorkerError && err.code === "worker_timeout" && err.status === 504,
      );
      const res = await supervisor.run(ECHO_WORKER, { ok: 1 }, { timeoutMs: 5000 });
      assert.deepEqual(res.echo, { ok: 1 });
    } finally {
      await supervisor.shutdown();
    }
  });

  it("handles worker crash without crashing host", async () => {
    const supervisor = createOfficeWorkerSupervisor();
    try {
      await assert.rejects(
        () => supervisor.run(CRASH_WORKER, {}),
        (err) => err instanceof OfficeWorkerError && err.code === "worker_crashed",
      );
      const res = await supervisor.run(ECHO_WORKER, { alive: true });
      assert.deepEqual(res.echo, { alive: true });
    } finally {
      await supervisor.shutdown();
    }
  });

  it("enforces concurrency and queue limits", async () => {
    const supervisor = createOfficeWorkerSupervisor({
      limits: { maxConcurrent: 1, maxQueue: 1, timeoutMs: 2000 },
    });
    try {
      const p1 = supervisor.run(SLEEP_WORKER, {}).catch(() => {});
      const p2 = supervisor.run(SLEEP_WORKER, {}).catch(() => {});
      await assert.rejects(
        () => supervisor.run(ECHO_WORKER, {}),
        (err) => err instanceof OfficeWorkerError && err.code === "worker_busy" && err.status === 503,
      );
      await supervisor.shutdown();
      await Promise.all([p1, p2]);
    } finally {
      await supervisor.shutdown();
    }
  });

  it("fails closed when isolation is unavailable", async () => {
    const supervisor = createOfficeWorkerSupervisor({ isolationAvailable: false });
    await assert.rejects(
      () => supervisor.run(ECHO_WORKER, {}),
      (err) => err instanceof OfficeWorkerError && err.code === "isolation_unavailable" && err.status === 503,
    );
    await supervisor.shutdown();
  });
});
