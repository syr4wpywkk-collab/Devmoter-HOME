// Zero-dependency local server emitted into every generated app (the user owns it
// and can run it with `node server.mjs`). Static, not templated: per-app values
// come from wrapper.manifest.json next to it. Binds 127.0.0.1 only.

export const SERVER_MJS = String.raw`import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import dns from "node:dns/promises";
import net from "node:net";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "wrapper.manifest.json"), "utf8"));
const HOST = "127.0.0.1";
const PORT = Number(process.env.PORT || 4173);
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, "data");
const PUBLIC = path.join(ROOT, "public");
const CSP = fs.readFileSync(path.join(PUBLIC, "csp.txt"), "utf8").trim();
const ORIGINS = new Set(manifest.network.allowedOrigins);
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".webmanifest": "application/manifest+json", ".svg": "image/svg+xml", ".txt": "text/plain; charset=utf-8" };
const SECURITY_HEADERS = { "content-security-policy": CSP, "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "cross-origin-opener-policy": "same-origin", "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()" };

function send(res, status, body, type = "application/json") {
  res.writeHead(status, { ...SECURITY_HEADERS, "content-type": type, "cache-control": "no-store" });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}
function log(req, status) {
  console.log(new Date().toISOString() + " " + req.method + " " + (req.url || "").split("?")[0].slice(0, 120) + " " + status);
}
function hostOk(req) {
  return req.headers.host === HOST + ":" + PORT || req.headers.host === "localhost:" + PORT;
}
// Same-origin only. A cross-origin page (including the framed target site) can't send
// the custom header without a CORS preflight, which this server never approves.
function appRequestOk(req) {
  if (req.headers["x-wrapper-app"] !== "1") return false;
  const origin = req.headers.origin;
  if (origin && origin !== "http://" + req.headers.host) return false;
  const site = req.headers["sec-fetch-site"];
  return !site || site === "same-origin";
}
function readBody(req, limit = 16 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on("data", (c) => { size += c.length; if (size > limit) { reject(new Error("body too large")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); } catch { reject(new Error("invalid JSON")); } });
    req.on("error", reject);
  });
}

function secretEnvName(s) {
  return s.ref.startsWith("env:") ? s.ref.slice(4) : "WRAPPER_SECRET_" + s.id.toUpperCase().replace(/-/g, "_");
}

let db = null;
async function database() {
  if (manifest.database.engine !== "sqlite") return null;
  if (!db) {
    const { DatabaseSync } = await import("node:sqlite");
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    db = new DatabaseSync(path.join(DATA_DIR, "app.sqlite"));
    db.exec("CREATE TABLE IF NOT EXISTS bookmarks (id TEXT PRIMARY KEY, title TEXT NOT NULL, url TEXT NOT NULL, created TEXT NOT NULL)");
  }
  return db;
}
function originAllowed(url) {
  try { return ORIGINS.has(new URL(url).origin); } catch { return false; }
}

async function handleData(req, res, rest) {
  const store = await database();
  if (!store) return send(res, 404, { error: "this app has no local database" });
  if (rest === "bookmarks" && req.method === "GET") return send(res, 200, store.prepare("SELECT id, title, url, created FROM bookmarks ORDER BY created DESC LIMIT 500").all());
  if (rest === "bookmarks" && req.method === "POST") {
    const body = await readBody(req);
    const url = typeof body.url === "string" ? body.url : "";
    if (!originAllowed(url)) return send(res, 400, { error: "url must be on an allowed origin" });
    const title = (typeof body.title === "string" && body.title.trim() ? body.title : url).replace(/[\u0000-\u001f]/g, " ").slice(0, 200);
    const row = { id: crypto.randomUUID(), title, url, created: new Date().toISOString() };
    store.prepare("INSERT INTO bookmarks (id, title, url, created) VALUES (?, ?, ?, ?)").run(row.id, row.title, row.url, row.created);
    return send(res, 201, row);
  }
  const m = rest.match(/^bookmarks\/([0-9a-f-]{36})$/);
  if (m && req.method === "DELETE") {
    store.prepare("DELETE FROM bookmarks WHERE id = ?").run(m[1]);
    res.writeHead(204, SECURITY_HEADERS); return res.end();
  }
  return send(res, 405, { error: "unsupported" });
}

function ipv4Parts(a) { return a.split(".").map(Number); }
// IPv4 embedded in IPv6 (mapped ::ffff:a.b.c.d in any spelling, compatible ::a.b.c.d, NAT64 64:ff9b::/96).
function embeddedIPv4(a) {
  if (!net.isIPv6(a)) return null;
  let s = a.toLowerCase();
  const dotted = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) { const p = ipv4Parts(dotted[1]); s = s.slice(0, -dotted[1].length) + ((p[0] << 8) | p[1]).toString(16) + ":" + ((p[2] << 8) | p[3]).toString(16); }
  const [head, tail = ""] = s.split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const groups = s.includes("::") ? [...h, ...Array(8 - h.length - t.length).fill("0"), ...t] : h;
  const g = groups.map((x) => parseInt(x || "0", 16));
  if (g.length !== 8) return null;
  const v4 = () => [g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255].join(".");
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || (g[5] === 0 && g[6] !== 0))) return v4();
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return v4();
  return null;
}
function unsafeAddress(a) {
  a = a.toLowerCase();
  const v4 = embeddedIPv4(a);
  if (v4) return unsafeAddress(v4);
  if (net.isIPv6(a)) return a === "::" || /^fe[89ab]/.test(a) || a.startsWith("ff");
  const p = ipv4Parts(a);
  return p[0] === 0 || (p[0] === 169 && p[1] === 254) || p[0] >= 224 || (p[0] === 100 && p[1] >= 64 && p[1] <= 127);
}
function localAddress(a) {
  a = a.toLowerCase();
  const v4 = embeddedIPv4(a);
  if (v4) return localAddress(v4);
  if (net.isIPv6(a)) return a === "::1" || /^f[cd]/.test(a);
  const p = ipv4Parts(a);
  return p[0] === 127 || p[0] === 10 || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168);
}
// A hostname from the API spec must not resolve to metadata/link-local/reserved addresses, nor to
// loopback/private ones unless the approved base URL names a local address literally.
// Returns the validated addresses so the connection can be pinned to one of them: resolving
// again at connect time (as global fetch does) would let a changed DNS answer redirect the
// request to an address this check never approved (DNS rebinding).
async function resolveTarget(url) {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const literal = net.isIP(host) !== 0 || host === "localhost";
  let addrs;
  try {
    addrs = literal && host !== "localhost"
      ? [{ address: host, family: net.isIP(host) }]
      : (await dns.lookup(host, { all: true })).map((r) => ({ address: r.address, family: r.family }));
  } catch { return { refusal: "API host does not resolve" }; }
  if (addrs.length === 0) return { refusal: "API host does not resolve" };
  for (const a of addrs) {
    if (unsafeAddress(a.address)) return { refusal: "API host resolves to a blocked address" };
    if (localAddress(a.address) && !literal) return { refusal: "API host name resolves to a local address" };
  }
  return { addrs };
}
// Upstream request pinned to one validated address. The custom lookup answers with that
// address only, so no second DNS resolution happens at connect time (and no env proxy is
// consulted: a proxy would resolve the hostname itself and defeat the pinning). For HTTPS,
// TLS still verifies the hostname (SNI + certificate); only the TCP target is the pinned IP.
function fetchPinned(target, headers, pinned) {
  return new Promise((resolvePromise, reject) => {
    const transport = target.protocol === "https:" ? https : http;
    const lookup = (hostname, options, callback) => {
      if (typeof options === "function") { callback = options; options = {}; }
      callback(null, pinned.address, pinned.family);
    };
    const req = transport.request(target, { method: "GET", headers, lookup, timeout: 10000 }, (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400) { res.destroy(); resolvePromise({ status, body: null, tooLarge: false }); return; }
      const chunks = []; let size = 0; let tooLarge = false;
      res.on("data", (chunk) => {
        if (tooLarge) return;
        size += chunk.length;
        if (size > 1024 * 1024) { tooLarge = true; req.destroy(); resolvePromise({ status, body: null, tooLarge: true }); return; }
        chunks.push(chunk);
      });
      res.on("end", () => { if (!tooLarge) resolvePromise({ status, body: Buffer.concat(chunks).toString("utf8"), tooLarge: false }); });
      res.on("error", (error) => { if (!tooLarge) reject(error); });
    });
    req.on("timeout", () => req.destroy(new Error("API request timed out")));
    req.on("error", reject);
    req.end();
  });
}
function redactDeep(value, secret) {
  if (JSON.isRawJSON(value)) return value;
  if (typeof value === "string") return value.split(secret).join("[redacted]");
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, secret));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [redactDeep(k, secret), redactDeep(v, secret)]));
  return value;
}

async function handleGateway(req, res, opId) {
  if (req.method !== "GET") return send(res, 405, { error: "only GET operations are generated" });
  const op = manifest.target.operations.find((o) => o.id === opId);
  if (!op || !manifest.target.apiBaseUrl) return send(res, 404, { error: "unknown operation" });
  const target = new URL(manifest.target.apiBaseUrl.replace(/\/+$/, "") + op.path);
  if (!ORIGINS.has(target.origin)) return send(res, 403, { error: "API origin is not allowed by the manifest" });
  const resolved = await resolveTarget(target);
  if (resolved.refusal) return send(res, 403, { error: resolved.refusal });
  const headers = { accept: "application/json" };
  let secretValue = null;
  for (const s of manifest.secrets) {
    const value = process.env[secretEnvName(s)];
    if (!value) return send(res, 503, { error: "credential reference " + s.id + " is not configured" });
    if (s.header) { headers[s.header.toLowerCase()] = (s.scheme || "") + value; secretValue = value; }
  }
  // The connection goes to the address the policy just approved — never to
  // whatever a second DNS lookup would return.
  const pinned = resolved.addrs[0];
  let upstream;
  try {
    upstream = await fetchPinned(target, headers, pinned);
  } catch (e) {
    return send(res, 502, { error: "API unreachable" });
  }
  if (upstream.status >= 300 && upstream.status < 400) return send(res, 502, { error: "API redirect refused" });
  if (upstream.tooLarge) return send(res, 502, { error: "API response larger than 1 MB" });
  let text = upstream.body;
  let parsed;
  try {
    // Numbers keep their exact source text (no rounding, no overflow to null); a number containing the key is redacted.
    parsed = JSON.parse(text, (key, value, context) => {
      if (typeof value !== "number" || !context || typeof context.source !== "string") return value;
      if (secretValue && context.source.includes(secretValue)) return "[redacted]";
      return String(value) === context.source ? value : JSON.rawJSON(context.source);
    });
  } catch { return send(res, 502, { error: "API did not return JSON" }); }
  if (upstream.status < 200 || upstream.status >= 300) return send(res, 502, { error: "API returned " + upstream.status });
  // Without a key the response passes through byte for byte. With a key it is always re-serialized from the
  // parsed value, so escaped spellings and overwritten duplicate members cannot carry the key past redaction.
  if (!secretValue) return send(res, 200, text);
  return send(res, 200, JSON.stringify(redactDeep(parsed, secretValue)));
}

function serveStatic(req, res) {
  if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { error: "method not allowed" });
  let rel = decodeURIComponent((req.url || "/").split("?")[0]);
  if (rel.endsWith("/")) rel += "index.html";
  const file = path.resolve(PUBLIC, "." + rel);
  if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return send(res, 404, { error: "not found" });
  res.writeHead(200, { ...SECURITY_HEADERS, "content-type": MIME[path.extname(file)] || "application/octet-stream" });
  if (req.method === "HEAD") return res.end();
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer(async (req, res) => {
  res.on("finish", () => log(req, res.statusCode));
  try {
    if (!hostOk(req)) return send(res, 421, { error: "unexpected Host header" });
    const url = (req.url || "/").split("?")[0];
    if (url.startsWith("/__wrapper/")) {
      if (!appRequestOk(req)) return send(res, 403, { error: "cross-origin access to app APIs is refused" });
      if (url.startsWith("/__wrapper/data/")) return await handleData(req, res, url.slice("/__wrapper/data/".length));
      if (url.startsWith("/__wrapper/api/")) return await handleGateway(req, res, decodeURIComponent(url.slice("/__wrapper/api/".length)));
      return send(res, 404, { error: "not found" });
    }
    return serveStatic(req, res);
  } catch (e) {
    return send(res, 400, { error: String(e.message || e).slice(0, 200) });
  }
});
server.listen(PORT, HOST, () => console.log("listening on http://" + HOST + ":" + PORT));
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => { server.close(); if (db) db.close(); process.exit(0); });
`;
