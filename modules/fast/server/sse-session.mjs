/**
 * Shared Server-Sent Events (SSE) session management for FAST server routes.
 * Handles headers, event framing, heartbeats, and idempotent cleanup.
 */

const DEFAULT_HEARTBEAT_MS = 15_000;

/**
 * Formats a single SSE frame according to the WHATWG EventSource specification.
 *
 * @param {object} params
 * @param {string} [params.event]
 * @param {unknown} [params.data]
 * @param {string} [params.id]
 * @param {number} [params.retry]
 * @returns {string}
 */
export function formatSseEvent({ event, data, id, retry } = {}) {
  const lines = [];
  if (id !== undefined && id !== null) {
    lines.push(`id: ${String(id).replace(/[\r\n]/g, "")}`);
  }
  if (event !== undefined && event !== null) {
    lines.push(`event: ${String(event).replace(/[\r\n]/g, "")}`);
  }
  if (Number.isInteger(retry) && retry >= 0) {
    lines.push(`retry: ${retry}`);
  }

  const serialized = typeof data === "string" ? data : JSON.stringify(data ?? null);
  for (const line of serialized.split(/\r?\n/)) {
    lines.push(`data: ${line}`);
  }

  return `${lines.join("\n")}\n\n`;
}

/**
 * Creates and starts an SSE session on the given HTTP request/response pair.
 *
 * @param {import("node:http").IncomingMessage} req
 * @param {import("node:http").ServerResponse} res
 * @param {object} [options]
 * @param {number} [options.heartbeatMs]
 * @returns {{
 *   send: (event: string, data: unknown, meta?: { id?: string; retry?: number }) => boolean,
 *   comment: (text: string) => boolean,
 *   close: () => void,
 *   onClose: (listener: () => void) => () => void,
 *   isClosed: () => boolean
 * }}
 */
export function createSseSession(req, res, { heartbeatMs = DEFAULT_HEARTBEAT_MS } = {}) {
  if (!req || !res || typeof res.writeHead !== "function" || typeof res.write !== "function") {
    throw new Error("Valid req and res objects are required for SSE session");
  }

  let closed = false;
  const closeListeners = new Set();
  let heartbeatTimer = null;

  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-store",
    "connection": "keep-alive"
  });

  const close = () => {
    if (closed) return;
    closed = true;
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    for (const listener of closeListeners) {
      try {
        listener();
      } catch {
        // Ignore cleanup listener errors to ensure all listeners run.
      }
    }
    closeListeners.clear();
    try {
      if (typeof res.end === "function") {
        res.end();
      }
    } catch {
      // Ignore write-after-end errors.
    }
  };

  if (typeof req.on === "function") {
    req.on("close", close);
    req.on("error", close);
  }
  if (typeof res.on === "function") {
    res.on("close", close);
    res.on("error", close);
  }

  if (Number.isFinite(heartbeatMs) && heartbeatMs > 0) {
    heartbeatTimer = setInterval(() => {
      if (closed) return;
      try {
        res.write(": heartbeat\n\n");
      } catch {
        close();
      }
    }, heartbeatMs);
    if (typeof heartbeatTimer.unref === "function") {
      heartbeatTimer.unref();
    }
  }

  return {
    send(event, data, meta = {}) {
      if (closed) return false;
      try {
        res.write(formatSseEvent({ event, data, ...meta }));
        return true;
      } catch {
        close();
        return false;
      }
    },
    comment(text) {
      if (closed) return false;
      try {
        const sanitized = String(text ?? "").replace(/[\r\n]/g, " ");
        res.write(`: ${sanitized}\n\n`);
        return true;
      } catch {
        close();
        return false;
      }
    },
    close,
    onClose(listener) {
      if (typeof listener !== "function") return () => {};
      if (closed) {
        try {
          listener();
        } catch {
          // Ignore.
        }
        return () => {};
      }
      closeListeners.add(listener);
      return () => {
        closeListeners.delete(listener);
      };
    },
    isClosed() {
      return closed;
    }
  };
}
