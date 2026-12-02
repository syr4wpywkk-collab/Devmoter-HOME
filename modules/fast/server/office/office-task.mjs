// Child-process task runner for CPU/memory-heavy Office operations (XLSX calc,
// PDF parsing/manipulation). Isolates untrusted document processing from the
// main server event loop, strips parent environment secrets, bounds V8 heap
// memory, and enforces timeout + AbortSignal cancellation.
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";

const CHILD_PATH = fileURLToPath(new URL("./office-task-child.mjs", import.meta.url));

export const DEFAULT_OFFICE_TASK_TIMEOUT_MS = 15_000;
export const DEFAULT_OFFICE_TASK_MAX_OLD_SPACE_MB = 256;

const SAFE_ENV_KEYS = ["NODE_ENV", "LANG", "LC_ALL", "TZ"];

function buildIsolatedEnv() {
  const env = {};
  for (const key of SAFE_ENV_KEYS) {
    if (process.env[key] !== undefined) {
      env[key] = process.env[key];
    }
  }
  return env;
}

/**
 * Run a named Office task in a short-lived isolated child process.
 *
 * @param {string} task - Task identifier handled by office-task-child.mjs.
 * @param {unknown} payload - JSON-serializable task payload.
 * @param {{ timeoutMs?: number, signal?: AbortSignal, maxOldSpaceMb?: number }} [options]
 * @returns {Promise<unknown>}
 */
export function runOfficeTask(task, payload, options = {}) {
  const timeoutMs =
    typeof options.timeoutMs === "number" && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_OFFICE_TASK_TIMEOUT_MS;
  const maxOldSpaceMb =
    typeof options.maxOldSpaceMb === "number" && options.maxOldSpaceMb > 0
      ? Math.floor(options.maxOldSpaceMb)
      : DEFAULT_OFFICE_TASK_MAX_OLD_SPACE_MB;
  const { signal } = options;

  if (signal?.aborted) {
    return Promise.reject(
      Object.assign(new Error("Office task was cancelled."), {
        code: "OFFICE_TASK_CANCELLED",
        cancelled: true,
      }),
    );
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    let killTimer = null;

    const child = fork(CHILD_PATH, [], {
      env: buildIsolatedEnv(),
      execArgv: [`--max-old-space-size=${maxOldSpaceMb}`],
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });

    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      if (stderr.length < 4096) {
        stderr += chunk.toString("utf8");
      }
    });

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    };

    const terminateChild = () => {
      if (child.killed) return;
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore if already exited.
      }
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore if already exited.
        }
      }, 250);
      killTimer.unref?.();
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      terminateChild();
      reject(err);
    };

    const succeed = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const onAbort = () => {
      fail(
        Object.assign(new Error("Office task was cancelled."), {
          code: "OFFICE_TASK_CANCELLED",
          cancelled: true,
        }),
      );
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    timer = setTimeout(() => {
      fail(
        Object.assign(new Error(`Office task timed out after ${timeoutMs}ms.`), {
          code: "OFFICE_TASK_TIMEOUT",
          timedOut: true,
        }),
      );
    }, timeoutMs);
    timer.unref?.();

    child.on("message", (msg) => {
      if (!msg || typeof msg !== "object") return;
      if (msg.ok) {
        succeed(msg.result);
      } else {
        const err = Object.assign(
          new Error(msg.error?.message || "Office task failed."),
          {
            status: msg.error?.status,
            code: msg.error?.code || "OFFICE_TASK_FAILED",
          },
        );
        fail(err);
      }
    });

    child.on("error", (err) => {
      fail(
        Object.assign(new Error(err?.message || "Office worker failed to start."), {
          code: "OFFICE_TASK_WORKER_ERROR",
        }),
      );
    });

    child.on("exit", (code, exitSignal) => {
      if (settled) return;
      const detail = stderr.trim();
      fail(
        Object.assign(
          new Error(
            `Office worker exited unexpectedly (code=${code}, signal=${exitSignal})${detail ? `: ${detail}` : ""}`,
          ),
          {
            code: "OFFICE_TASK_WORKER_CRASHED",
            crashed: true,
          },
        ),
      );
    });

    child.send({ task, payload });
  });
}
