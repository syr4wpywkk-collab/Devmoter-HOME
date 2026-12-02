import { attachSocketScope, verifySocketScope } from "./home-lifetime.mjs";
import { randomBytes } from "node:crypto";
import { WebSocketServer } from "ws";
import { expectedRequestOrigin, parseTrustedProxies } from "./auth.mjs";
import { browserActionClass } from "./browser-agent.mjs";

const SOCKET_PATH = /^\/api\/browser\/sessions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/socket$/;
export const BROWSER_PROTOCOL = "devmoter-browser.v1";
const TICKET_PROTOCOL_PREFIX = "devmoter-ticket.";
export const BROWSER_TICKET_TTL_MS = 20 * 1000;
const MAX_PENDING_TICKETS = 32;
const MAX_CLIENT_MESSAGE_BYTES = 16 * 1024;
const MAX_MESSAGES_PER_SECOND = 60;
const MAX_PENDING_ACTIONS = 32;
const MAX_PENDING_UPGRADES = 32;
const UPGRADE_TIMEOUT_MS = 5000;
const FRAME_HEADER_BYTES = 12;

// One-time WebSocket tickets: 32 random bytes, 20 s TTL, deleted before they
// are checked, bound to session, device, exact Origin and driver generation.
export function createBrowserSocketTickets({ now = Date.now, ttlMs = BROWSER_TICKET_TTL_MS, maxPending = MAX_PENDING_TICKETS } = {}) {
  const tickets = new Map();
  function prune() {
    const current = now();
    for (const [ticket, grant] of tickets) if (grant.expiresAt <= current) tickets.delete(ticket);
  }
  function issue({ sessionId, deviceId, origin, generation, homeScope }) {
    prune();
    for (const [ticket, grant] of tickets) {
      if (grant.sessionId === sessionId && grant.deviceId === deviceId) tickets.delete(ticket);
    }
    if (tickets.size >= maxPending) {
      throw Object.assign(new Error("Too many pending browser connections"), { statusCode: 429, code: "ticket_limit" });
    }
    const ticket = randomBytes(32).toString("hex");
    tickets.set(ticket, { sessionId, deviceId, origin, generation, expiresAt: now() + ttlMs, ...(homeScope ? { homeScope } : {}) });
    return { ticket, expiresInMs: ttlMs };
  }
  function consume(ticket, { sessionId, origin }) {
    const grant = tickets.get(ticket);
    if (!grant) return null;
    tickets.delete(ticket);
    if (grant.sessionId !== sessionId || grant.origin !== origin || grant.expiresAt <= now()) return null;
    return grant;
  }
  function revokeDevice(deviceId) {
    for (const [ticket, grant] of tickets) if (grant.deviceId === deviceId) tickets.delete(ticket);
  }
  function revokeSession(sessionId) {
    for (const [ticket, grant] of tickets) if (grant.sessionId === sessionId) tickets.delete(ticket);
  }
  return { issue, consume, revokeDevice, revokeSession, get size() { prune(); return tickets.size; } };
}

// Binary frame: "DMBF" magic, uint32 seq, uint16 width, uint16 height, JPEG.
export function encodeFrame(frame) {
  const header = Buffer.alloc(FRAME_HEADER_BYTES);
  header.write("DMBF", 0, "ascii");
  header.writeUInt32BE(frame.seq >>> 0, 4);
  header.writeUInt16BE(Math.min(frame.width, 0xffff), 8);
  header.writeUInt16BE(Math.min(frame.height, 0xffff), 10);
  return Buffer.concat([header, frame.data]);
}

function rejectUpgrade(socket, status = 403, message = "Forbidden") {
  if (socket.destroyed) return;
  try {
    socket.end(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch { socket.destroy(); }
}

function parseProtocols(req) {
  return String(req.headers["sec-websocket-protocol"] || "").split(",").map(item => item.trim()).filter(Boolean);
}

function errorCode(error) {
  return typeof error?.code === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(error.code) ? error.code : "action_failed";
}

export function bindBrowserViewer(webSocket, manager, grant, { now = Date.now, audit = null } = {}) {
  let windowStart = now(), windowCount = 0, pending = 0;
  let handle = null, disconnected = false;
  const controller = new AbortController();
  const detach = () => {
    disconnected = true;
    controller.abort();
    const current = handle;
    handle = null;
    try { current?.detach(); } catch {}
  };
  let terminated = false;
  const terminate = () => {
    detach();
    if (terminated) return;
    terminated = true;
    try { webSocket.terminate?.(); } catch {}
  };
  const close = (code, reason) => {
    detach();
    try { webSocket.close(code, String(reason || "").slice(0, 120)); } catch { terminate(); }
  };
  const send = value => {
    if (disconnected || grant.homeScope?.signal.aborted || webSocket.readyState !== webSocket.OPEN) return;
    try { webSocket.send(value, error => { if (error) terminate(); }); } catch { terminate(); }
  };
  const sink = {
    event: event => send(JSON.stringify(event)),
    frame: frame => send(encodeFrame(frame)),
    close
  };
  // Install listeners before attaching, including a synchronous failure during attach.
  webSocket.on("close", detach);
  webSocket.on("error", terminate);
  try {
    handle = manager.attachViewer(grant.sessionId, sink, { deviceId: grant.deviceId });
    if (disconnected) { detach(); return null; }
  } catch (error) {
    close(4003, errorCode(error));
    return null;
  }
  webSocket.on("message", (data, isBinary) => {
    if (disconnected || !handle || grant.homeScope?.signal.aborted) return;
    const current = now();
    if (current - windowStart >= 1000) { windowStart = current; windowCount = 0; }
    windowCount += 1;
    if (windowCount > MAX_MESSAGES_PER_SECOND) { close(4029, "rate_limited"); return; }
    if (isBinary || data.length > MAX_CLIENT_MESSAGE_BYTES) { close(4400, "bad_message"); return; }
    let message;
    try { message = JSON.parse(String(data)); } catch { close(4400, "bad_message"); return; }
    if (message?.t === "ack" && Number.isSafeInteger(message.seq) && message.seq >= 0 && message.seq <= 0xffffffff) {
      try { handle.ack(message.seq); } catch { close(4400, "bad_message"); }
    } else if (message?.t === "act") {
      const id = Number.isSafeInteger(message.id) ? message.id : null;
      const action = message.action;
      if (id === null || !Number.isSafeInteger(message.generation) || !action || typeof action !== "object" || Array.isArray(action) || typeof action.type !== "string") {
        send(JSON.stringify({ t: "result", id, ok: false, error: "invalid_action" }));
        return;
      }
      if (pending >= MAX_PENDING_ACTIONS) {
        send(JSON.stringify({ t: "result", id, ok: false, error: "too_many_actions" }));
        return;
      }
      const log = entry => {
        try {
          void Promise.resolve(audit?.record({
            actor: "user", deviceId: grant.deviceId, event: "action", sessionId: grant.sessionId,
            action, capability: browserActionClass(action.type), transport: "websocket", ...entry
          })).catch(() => {});
        } catch {}
      };
      pending += 1;
      // Invoke act synchronously so the action observes this connection's
      // AbortSignal from the start; a close after this point aborts it (#154).
      let actPromise;
      if (disconnected) {
        actPromise = Promise.reject(Object.assign(new Error("Socket closed"), { code: "socket_closed" }));
      } else {
        try {
          actPromise = Promise.resolve(manager.act(grant.sessionId, action, {
            holder: "user", generation: message.generation, deviceId: grant.deviceId,
            signal: grant.homeScope ? AbortSignal.any([controller.signal,grant.homeScope.signal]) : controller.signal
          }));
        } catch (error) {
          actPromise = Promise.reject(error);
        }
      }
      void actPromise.then(result => {
        log({ ok: result?.ok !== false });
        const { data: _data, ...rest } = result || {};
        send(JSON.stringify({ t: "result", id, ok: true, result: rest }));
      }).catch(error => {
        log({ ok: false, code: errorCode(error) });
        send(JSON.stringify({ t: "result", id, ok: false, error: errorCode(error) }));
      }).finally(() => { pending -= 1; });
    } else if (message?.t === "ping") {
      send(JSON.stringify({ t: "pong" }));
    } else {
      close(4400, "bad_message");
    }
  });
  return handle;
}

export function installBrowserWebSocketEndpoint(
  server,
  manager,
  tickets,
  {
    publicOrigin = "",
    trustedProxies = parseTrustedProxies(process.env.DEVMOTER_TRUST_PROXY),
    isDeviceActive = async () => true,
    audit = null,
    upgradeTimeoutMs = UPGRADE_TIMEOUT_MS
  } = {}
) {
  if (!Number.isSafeInteger(upgradeTimeoutMs) || upgradeTimeoutMs < 1 || upgradeTimeoutMs > UPGRADE_TIMEOUT_MS) {
    throw new Error("Invalid browser upgrade timeout");
  }
  const pendingUpgrades = new Map();
  let closed = false;
  const webSockets = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_CLIENT_MESSAGE_BYTES,
    perMessageDeflate: false,
    handleProtocols(protocols) { return protocols.has(BROWSER_PROTOCOL) ? BROWSER_PROTOCOL : false; }
  });

  const onUpgrade = (req, socket, head) => {
    let url;
    try { url = new URL(req.url, "http://localhost"); } catch { return; }
    if (!url.pathname.startsWith("/api/browser/")) return;
    socket.on("error", () => socket.destroy());
    if (closed) { rejectUpgrade(socket, 503, "Service Unavailable"); return; }
    const match = url.pathname.match(SOCKET_PATH);
    if (!match || req.method !== "GET") { rejectUpgrade(socket, 404, "Not Found"); return; }
    const origin = String(req.headers.origin || "");
    let expectedOrigin;
    try { expectedOrigin = expectedRequestOrigin(req, publicOrigin, { trustedProxies }); } catch { rejectUpgrade(socket); return; }
    let normalizedOrigin = "";
    try { normalizedOrigin = new URL(origin).origin; } catch { /* rejected below */ }
    if (!origin || origin === "null" || !expectedOrigin || normalizedOrigin !== expectedOrigin) { rejectUpgrade(socket); return; }
    const protocols = parseProtocols(req);
    const ticketValue = protocols.find(value => value.startsWith(TICKET_PROTOCOL_PREFIX)) || "";
    const ticket = ticketValue.slice(TICKET_PROTOCOL_PREFIX.length);
    if (!protocols.includes(BROWSER_PROTOCOL) || !/^[a-f0-9]{64}$/.test(ticket)) { rejectUpgrade(socket, 401, "Unauthorized"); return; }
    const grant = tickets.consume(ticket, { sessionId: match[1], origin });
    if (!grant) { rejectUpgrade(socket); return; }
    if (pendingUpgrades.size >= MAX_PENDING_UPGRADES) { rejectUpgrade(socket, 429, "Too Many Requests"); return; }

    // Keep the slot until authentication settles, even if the peer disconnects
    // or times out. Otherwise a hung verifier could accumulate without bound.
    let cancelled = false;
    const cancel = (status, message) => {
      if (cancelled) return;
      cancelled = true;
      clearTimeout(timer);
      if (status) rejectUpgrade(socket, status, message);
    };
    const onClose = () => cancel();
    const timer = setTimeout(() => cancel(503, "Service Unavailable"), upgradeTimeoutMs);
    timer.unref?.();
    socket.once("close", onClose);
    pendingUpgrades.set(socket, cancel);
    void Promise.resolve().then(() => {
      if (cancelled || closed || socket.destroyed) return false;
      return Promise.all([isDeviceActive(grant.deviceId), verifySocketScope(grant.homeScope)]).then(values => values.every(Boolean));
    }).then(active => {
      if (cancelled || closed || socket.destroyed) return;
      if (!active) { cancel(403, "Forbidden"); return; }
      let session;
      try { session = manager.get(grant.sessionId, { deviceId: grant.deviceId }); }
      catch { cancel(403, "Forbidden"); return; }
      if (session.driver.generation !== grant.generation) { cancel(409, "Conflict"); return; }
      clearTimeout(timer);
      socket.off("close", onClose);
      try {
        webSockets.handleUpgrade(req, socket, head, webSocket => {
          if (attachSocketScope(grant.homeScope, webSocket)) bindBrowserViewer(webSocket, manager, grant, { audit });
        });
      } catch { socket.destroy(); }
    }).catch(() => cancel(403, "Forbidden")).finally(() => {
      clearTimeout(timer);
      socket.off("close", onClose);
      pendingUpgrades.delete(socket);
    });
  };

  server.on("upgrade", onUpgrade);
  return {
    close() {
      closed = true;
      server.off("upgrade", onUpgrade);
      for (const cancel of pendingUpgrades.values()) cancel(503, "Service Unavailable");
      for (const client of webSockets.clients) client.terminate();
      webSockets.close();
    }
  };
}
