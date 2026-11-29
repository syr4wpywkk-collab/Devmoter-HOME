// Zero-dependency local server emitted into every generated app (the user owns it
// and can run it with `node server.mjs`). Static, not templated: per-app values
// come from wrapper.manifest.json next to it. Binds 127.0.0.1 only.

export const SERVER_MJS = String.raw`import http from "node:http";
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
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0) && (g[6] || g[7])) return v4();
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
async function targetRefusal(url) {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const literal = net.isIP(host) !== 0 || host === "localhost";
  let addrs;
  try { addrs = literal && host !== "localhost" ? [host] : (await dns.lookup(host, { all: true })).map((r) => r.address); }
  catch { return "API host does not resolve"; }
  for (const a of addrs) {
    if (unsafeAddress(a)) return "API host resolves to a blocked address";
    if (localAddress(a) && !literal) return "API host name resolves to a local address";
  }
  return null;
}
function containsSecret(value, secret) {
  if (typeof value === "string") return value.includes(secret);
  if (typeof value === "number") return String(value).includes(secret);
  if (Array.isArray(value)) return value.some((v) => containsSecret(v, secret));
  if (value && typeof value === "object") return Object.entries(value).some(([k, v]) => k.includes(secret) || containsSecret(v, secret));
  return false;
}
function redactDeep(value, secret) {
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
  const refusal = await targetRefusal(target);
  if (refusal) return send(res, 403, { error: refusal });
  const headers = { accept: "application/json" };
  let secretValue = null;
  for (const s of manifest.secrets) {
    const value = process.env[s.ref.slice(4)];
    if (!value) return send(res, 503, { error: "secret " + s.id + " is not configured (" + s.ref + ")" });
    if (s.header) { headers[s.header.toLowerCase()] = (s.scheme || "") + value; secretValue = value; }
  }
  let upstream;
  try {
    upstream = await fetch(target, { headers, redirect: "manual", signal: AbortSignal.timeout(10000) });
  } catch (e) {
    return send(res, 502, { error: "API unreachable" });
  }
  if (upstream.status >= 300 && upstream.status < 400) return send(res, 502, { error: "API redirect refused" });
  const reader = upstream.body ? upstream.body.getReader() : null;
  const chunks = []; let size = 0;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > 1024 * 1024) { await reader.cancel(); return send(res, 502, { error: "API response larger than 1 MB" }); }
    chunks.push(value);
  }
  let text = Buffer.concat(chunks).toString("utf8");
  let parsed;
  try { parsed = JSON.parse(text); } catch { return send(res, 502, { error: "API did not return JSON" }); }
  if (!upstream.ok) return send(res, 502, { error: "API returned " + upstream.status });
  // Redact after decoding so escaped forms (\u0041...) of the key cannot slip through.
  // Untouched responses are passed through byte for byte (no re-serialization, so large integers survive).
  if (!secretValue) return send(res, 200, text);
  // A numeric key can only appear as a JSON number; refuse instead of guessing.
  if (/^[0-9.eE+-]+$/.test(secretValue) && text.includes(secretValue)) return send(res, 502, { error: "API response contained the API key; refused" });
  if (!containsSecret(parsed, secretValue)) return send(res, 200, text);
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
