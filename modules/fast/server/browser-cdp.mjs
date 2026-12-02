// Minimal Chrome DevTools Protocol client over --remote-debugging-pipe.
// The pipe transport keeps CDP off every TCP port: only the DevMoter process
// that spawned Chromium holds the file descriptors, so agents and other local
// processes cannot attach to the browser directly.

const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_MAX_MESSAGE_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_OUTGOING_BYTES = 1024 * 1024;
const DEFAULT_MAX_QUEUED_OUTGOING_BYTES = 4 * 1024 * 1024;
const MAX_PENDING = 256;

export class CdpError extends Error {
  constructor(message, { code = "cdp_error", statusCode = 502, method = null } = {}) {
    super(message);
    this.name = "CdpError";
    this.code = code;
    this.statusCode = statusCode;
    this.method = method;
  }
}

/**
 * Creates a CDP connection over a NUL-delimited JSON pipe pair (Chromium's
 * --remote-debugging-pipe: the browser reads fd 3 and writes fd 4).
 */
export function createCdpPipeConnection({
  writable,
  readable,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxMessageBytes = DEFAULT_MAX_MESSAGE_BYTES,
  maxOutgoingBytes = DEFAULT_MAX_OUTGOING_BYTES,
  maxQueuedOutgoingBytes = DEFAULT_MAX_QUEUED_OUTGOING_BYTES
}) {
  if (!writable || typeof writable.write !== "function" || !readable || typeof readable.on !== "function") {
    throw new Error("CDP pipe connection requires readable and writable streams");
  }

  for (const limit of [maxMessageBytes, maxOutgoingBytes, maxQueuedOutgoingBytes]) {
    if (!Number.isSafeInteger(limit) || limit <= 0) {
      throw new RangeError("CDP byte limits must be positive safe integers");
    }
  }

  let nextId = 1;
  let closed = false;
  let closeReason = null;
  let buffered = null;
  let bufferedBytes = 0;
  let queuedOutgoingBytes = 0;

  const pending = new Map();
  const listeners = new Map();
  const closeListeners = new Set();
  let drainAllowed = null;

  function emit(method, params, sessionId) {
    const handlers = listeners.get(method);
    if (!handlers) return;
    for (const handler of [...handlers]) {
      try { handler(params || {}, sessionId || null); } catch { /* Event handlers must not break the reader. */ }
    }
  }

  function close(reason = "closed") {
    if (closed) return;
    closed = true;
    closeReason = reason;
    buffered = null;
    bufferedBytes = 0;

    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new CdpError("CDP connection closed: " + reason, { code: "cdp_closed", method: entry.method }));
    }
    pending.clear();
    readable.off?.("data", onData);
    readable.off?.("end", onEnd);

    for (const handler of [...closeListeners]) {
      try { handler(reason); } catch { /* Close handlers are best-effort. */ }
    }
    closeListeners.clear();
    listeners.clear();
  }

  function dispatch(text) {
    let message;
    try { message = JSON.parse(text); } catch {
      close("invalid_message");
      return;
    }

    if (!message || typeof message !== "object") return;

    if (Number.isSafeInteger(message.id)) {
      const entry = pending.get(message.id);
      if (!entry) return;

      pending.delete(message.id);
      clearTimeout(entry.timer);

      if (message.error) {
        const detail = typeof message.error.message === "string"
          ? message.error.message.slice(0, 500)
          : "CDP command failed";

        entry.reject(new CdpError(detail, {
          code: "cdp_command_failed",
          method: entry.method
        }));
      } else {
        entry.resolve(message.result || {});
      }
      return;
    }

    if (!drainAllowed && typeof message.method === "string") {
      emit(message.method, message.params, message.sessionId);
    }
  }

  function appendIncoming(part) {
    if (!part.length) return true;

    const required = bufferedBytes + part.length;

    if (required > maxMessageBytes) {
      close("message_too_large");
      return false;
    }

    if (!buffered || buffered.length < required) {
      const capacity = Math.min(
        maxMessageBytes,
        Math.max(required, 4096, (buffered?.length || 0) * 2)
      );
      const replacement = Buffer.allocUnsafe(capacity);

      if (bufferedBytes) {
        buffered.copy(replacement, 0, 0, bufferedBytes);
      }

      buffered = replacement;
    }

    part.copy(buffered, bufferedBytes);
    bufferedBytes = required;
    return true;

  }

  function onData(chunk) {
    if (closed) return;

    const data = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(String(chunk), "utf8");

    let start = 0;
    let index;

    while ((index = data.indexOf(0, start)) !== -1) {
      if (!appendIncoming(data.subarray(start, index))) return;

      const text = bufferedBytes
        ? buffered.toString("utf8", 0, bufferedBytes)
        : "";

      buffered = null;
      bufferedBytes = 0;

      dispatch(text);

      if (closed) return;
      start = index + 1;
    }

    if (start < data.length) {
      appendIncoming(data.subarray(start));
    }
  }

  function onEnd() { close("pipe_ended"); }
  function onError() { close("pipe_error"); }

  readable.on("data", onData);
  readable.once?.("end", onEnd);

  // Error listeners stay attached after close: a pipe that errors later
  // (EPIPE/ECONNRESET when Chromium exits) must not crash the server.
  readable.on?.("error", onError);
  writable.on?.("error", onError);

  // Once a session starts stopping only its shutdown commands may still go out.
  function drain(allowed = []) {
    drainAllowed = new Set(allowed);
    for (const [id, entry] of pending) {
      if (drainAllowed.has(entry.method)) continue;
      pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(new CdpError("CDP connection is shutting down", {
        code: "cdp_draining", statusCode: 409, method: entry.method
      }));
    }
  }

  function send(method, params = {}, { sessionId = null, timeout = timeoutMs } = {}) {
    if (closed) {
      return Promise.reject(new CdpError(
        "CDP connection closed: " + closeReason,
        { code: "cdp_closed", method }
      ));
    }

    if (drainAllowed && !drainAllowed.has(method)) {
      return Promise.reject(new CdpError(
        "CDP connection is shutting down",
        { code: "cdp_draining", statusCode: 409, method }
      ));
    }

    if (typeof method !== "string" || !/^[A-Z][A-Za-z]+\.[a-zA-Z]+$/.test(method)) {
      return Promise.reject(new CdpError(
        "Invalid CDP method",
        { code: "cdp_invalid_method", statusCode: 500, method }
      ));
    }

    if (pending.size >= MAX_PENDING) {
      return Promise.reject(new CdpError(
        "Too many pending CDP commands",
        { code: "cdp_backpressure", statusCode: 503, method }
      ));
    }

    const id = nextId++;
    const message = { id, method, params: params || {} };

    if (sessionId) message.sessionId = sessionId;

    const payload = JSON.stringify(message);
    const payloadBytes = Buffer.byteLength(payload, "utf8");

    if (payloadBytes > maxOutgoingBytes) {
      return Promise.reject(new CdpError(
        "CDP command too large",
        { code: "cdp_message_too_large", statusCode: 413, method }
      ));
    }

    // The delimiter also occupies space in the transport.
    const transportBytes = payloadBytes + 1;

    if (queuedOutgoingBytes + transportBytes > maxQueuedOutgoingBytes) {
      return Promise.reject(new CdpError(
        "CDP outgoing byte budget exhausted",
        { code: "cdp_backpressure", statusCode: 503, method }
      ));
    }

    queuedOutgoingBytes += transportBytes;

    let accounted = true;

    function releaseOutgoing() {
      if (!accounted) return;
      accounted = false;
      queuedOutgoingBytes -= transportBytes;
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);

        // A command timeout does not release transport bytes.
        // They are released only when the actual write completes.
        reject(new CdpError(
          "CDP command timed out: " + method,
          { code: "cdp_timeout", statusCode: 504, method }
        ));
      }, timeout);

      pending.set(id, { resolve, reject, timer, method });

      try {
        writable.write(payload + "\0", error => {
          releaseOutgoing();

          if (error) {
            close("write_failed");
          }
        });
      } catch {
        releaseOutgoing();
        pending.delete(id);
        clearTimeout(timer);
        close("write_failed");

        reject(new CdpError(
          "CDP write failed",
          { code: "cdp_closed", method }
        ));
      }
    });
  }

  function on(method, handler) {
    if (!listeners.has(method)) listeners.set(method, new Set());
    listeners.get(method).add(handler);
    return () => listeners.get(method)?.delete(handler);
  }

  function onClose(handler) {
    if (closed) {
      queueMicrotask(() => handler(closeReason));
      return () => {};
    }
    closeListeners.add(handler);
    return () => closeListeners.delete(handler);
  }

  return {
    send,
    on,
    onClose,
    close,
    drain,
    get draining() { return drainAllowed !== null; },
    get closed() { return closed; },
    get pendingCount() { return pending.size; },
    get queuedOutgoingBytes() { return queuedOutgoingBytes; }
  };
}
