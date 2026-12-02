import { Worker } from "node:worker_threads";

export const DEFAULT_WORKER_LIMITS = Object.freeze({
  timeoutMs: 10_000,
  maxConcurrent: 4,
  maxQueue: 16,
  maxOldGenerationSizeMb: 256,
  maxYoungGenerationSizeMb: 64,
});

export class OfficeWorkerError extends Error {
  constructor(code, message, status = 500) {
    super(message);
    this.name = "OfficeWorkerError";
    this.code = code;
    this.status = status;
  }
}

/**
 * Supervises isolated worker execution for Office document parsing/conversion.
 * Enforces concurrency, queue, memory, and timeout bounds and fails closed
 * when isolation is unavailable or a worker terminates abnormally.
 */
export function createOfficeWorkerSupervisor(options = {}) {
  const limits = {
    ...DEFAULT_WORKER_LIMITS,
    ...(options.limits ?? {}),
  };
  const isolationAvailable = options.isolationAvailable ?? typeof Worker === "function";

  let activeCount = 0;
  let closed = false;
  const activeWorkers = new Set();
  const queue = [];

  const drainQueue = () => {
    while (!closed && activeCount < limits.maxConcurrent && queue.length > 0) {
      const next = queue.shift();
      next.start();
    }
  };

  const executeInWorker = (workerEntry, payload, taskTimeoutMs) =>
    new Promise((resolve, reject) => {
      if (!isolationAvailable) {
        reject(new OfficeWorkerError("isolation_unavailable", "Worker isolation is unavailable", 503));
        return;
      }
      if (closed) {
        reject(new OfficeWorkerError("supervisor_closed", "Worker supervisor is shut down", 503));
        return;
      }

      let settled = false;
      const finish = (err, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        activeWorkers.delete(worker);
        activeCount = Math.max(0, activeCount - 1);
        drainQueue();
        if (err) reject(err);
        else resolve(result);
      };

      let worker;
      try {
        const isUrl = workerEntry instanceof URL;
        worker = new Worker(workerEntry, {
          ...(isUrl ? {} : { eval: true }),
          workerData: payload,
          env: {},
          resourceLimits: {
            maxOldGenerationSizeMb: limits.maxOldGenerationSizeMb,
            maxYoungGenerationSizeMb: limits.maxYoungGenerationSizeMb,
          },
        });
      } catch {
        activeCount = Math.max(0, activeCount - 1);
        drainQueue();
        reject(new OfficeWorkerError("isolation_unavailable", "Failed to spawn isolated worker", 503));
        return;
      }

      activeWorkers.add(worker);

      const timer = setTimeout(() => {
        worker.terminate().catch(() => {});
        finish(new OfficeWorkerError("worker_timeout", "Document processing timed out", 504));
      }, taskTimeoutMs);

      worker.once("message", (msg) => {
        if (msg && msg.ok === true) {
          finish(null, msg.result);
        } else {
          const message = typeof msg?.error === "string" ? msg.error : "Document processing failed";
          finish(new OfficeWorkerError("worker_failed", message, 400));
        }
      });

      worker.once("error", () => {
        finish(new OfficeWorkerError("worker_crashed", "Document worker crashed", 500));
      });

      worker.once("exit", (code) => {
        if (!settled) {
          finish(
            new OfficeWorkerError(
              "worker_exited",
              `Document worker exited unexpectedly (code ${code})`,
              500,
            ),
          );
        }
      });
    });

  const run = (workerEntry, payload, taskOptions = {}) => {
    if (!isolationAvailable) {
      return Promise.reject(
        new OfficeWorkerError("isolation_unavailable", "Worker isolation is unavailable", 503),
      );
    }
    if (closed) {
      return Promise.reject(
        new OfficeWorkerError("supervisor_closed", "Worker supervisor is shut down", 503),
      );
    }

    const taskTimeoutMs = taskOptions.timeoutMs ?? limits.timeoutMs;

    if (activeCount < limits.maxConcurrent) {
      activeCount += 1;
      return executeInWorker(workerEntry, payload, taskTimeoutMs);
    }

    if (queue.length >= limits.maxQueue) {
      return Promise.reject(
        new OfficeWorkerError("worker_busy", "Document worker queue is full", 503),
      );
    }

    return new Promise((resolve, reject) => {
      queue.push({
        start: () => {
          activeCount += 1;
          executeInWorker(workerEntry, payload, taskTimeoutMs).then(resolve, reject);
        },
        reject,
      });
    });
  };

  const shutdown = async () => {
    closed = true;
    while (queue.length > 0) {
      const next = queue.shift();
      next.reject(new OfficeWorkerError("supervisor_closed", "Worker supervisor is shut down", 503));
    }
    const terminations = [...activeWorkers].map((w) => w.terminate().catch(() => {}));
    activeWorkers.clear();
    await Promise.all(terminations);
  };

  const stats = () => ({
    activeCount,
    queuedCount: queue.length,
    closed,
    limits: { ...limits },
  });

  return { run, shutdown, stats };
}
