import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, request, type Server } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { builtinModules, createModuleRegistry } from "@devmoter/module-registry";
import { createHomeApi } from "../server/api.ts";
import { parseCookies, type AuthFetcher } from "../server/home-auth.ts";
import type { HomeDetection } from "@devmoter/contracts";

const root = mkdtempSync(path.join(tmpdir(), "home-auth-"));
const API = "0123456789abcdef0123456789abcdef";
writeFileSync(path.join(root, "api-token"), API);
const TOKEN = `dsasess_${"a".repeat(64)}`;
const TRUSTED = `dsadev_${"b".repeat(64)}`;
const STALE = `dsadev_${"c".repeat(64)}`;
const ROTATED = `dsasess_${"d".repeat(64)}`;
let rotateTo: string | null = null;

type Seen = { method: string; path: string; headers: Record<string, string>; body?: string };
const seen: Seen[] = [];
let agentDown = false;
let sessionValid = true;
const session = (current: boolean, device = "home-xxxxxxxxxxxxxxxxxxxxxx") => ({
  id: current ? "ses_me" : "ses_other", user: "owner", method: "password", mfa: false, device_id: device,
  issued_at: 1_800_000_000_000, expires_at: Date.now() + 3_600_000, last_seen: 1_800_000_000_000, state: "active", current
});
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const agent: AuthFetcher = async (url, init) => {
  seen.push({ method: init.method, path: url.pathname, headers: init.headers, body: init.body });
  if (agentDown) throw new TypeError("fetch failed");
  if (init.headers.authorization !== `Bearer ${API}`) return reply(401, { error: "unauthorized" });
  const s = init.headers["x-devmoter-session"];
  switch (`${init.method} ${url.pathname}`) {
    case "GET /v1/auth/status": return reply(200, { configured: true, passkeys: { available: true, rp_id: "localhost", origins: ["http://localhost:8788", "http://localhost:8790"] } });
    case "POST /v1/auth/passkey/options": return reply(200, { publicKey: { challenge: "Y2hhbGxlbmdl", rpId: "localhost" } });
    case "POST /v1/auth/passkey/login": {
      const b = JSON.parse(init.body ?? "{}") as { signature: string; device: string };
      if (b.signature !== "c2ln") return reply(401, { error: "invalid-credentials" });
      return reply(200, { token: TOKEN, session: { ...session(true, b.device), method: "passkey", mfa: true } });
    }
    case "POST /v1/auth/login": {
      const b = JSON.parse(init.body ?? "{}") as { password: string; device: string; remember_device?: boolean; device_token?: string };
      if (b.password !== "right password!") return reply(401, { error: "invalid-credentials" });
      if (b.device_token === STALE) return reply(401, { error: "mfa-required" });
      return reply(200, { token: TOKEN, session: session(true, b.device), ...(b.remember_device ? { device_token: TRUSTED } : {}) });
    }
    default:
      if (s !== TOKEN || !sessionValid) return reply(401, { error: "session-invalid" });
      if (url.pathname === "/v1/auth/session") return reply(200, { session: session(true), failed_logins_24h: 2 });
      if (url.pathname === "/v1/auth/sessions") return reply(200, { sessions: [session(true), { ...session(false), suspicious: "after_failed_logins" }] });
      if (url.pathname === "/v1/auth/activity") return reply(200, { activity: [{ at: 1, principal: "user:owner", method: "password", success: false, event: "login_failed", session_id: null }] });
      if (url.pathname === "/v1/auth/revoke") return reply(200, { revoked: 1 });
      if (url.pathname === "/v1/auth/devices") return reply(200, { devices: [{ id: "tdv_1", device_id: "home-xxxxxxxxxxxxxxxxxxxxxx", created_at: 1, expires_at: 2, digest: "x" }, { id: "tdv_2", device_id: "home-yyyyyyyyyyyyyyyyyyyyyy", created_at: 1, expires_at: 2 }] });
      if (url.pathname === "/v1/auth/devices/remove") return reply(200, { removed: 1, revoked: 1 });
      if (url.pathname === "/v1/auth/logout") return reply(200, { ok: true });
      if (url.pathname === "/v1/auth/passkeys") return reply(200, { passkeys: [{ id: "cred1", name: "Laptop", created_at: 1, last_used_at: null, synced: true, public_key: { alg: -7, key: "x" } }] });
      if (url.pathname === "/v1/auth/passkeys/register/options") return reply(200, { publicKey: { challenge: "Y2g", user: { id: "dXNlcg" } } });
      if (url.pathname === "/v1/auth/passkeys/register") return reply(200, { passkey: { id: "cred2" } });
      if (url.pathname === "/v1/auth/passkeys/remove") return reply(200, { removed: 1, revoked: 2 });
      if (url.pathname === "/v1/auth/rotate") return reply(200, rotateTo ? { rotated: true, token: rotateTo } : { rotated: false });
      if (url.pathname === "/v1/auth/mfa") return reply(200, { enabled: false, pending: true });
      if (url.pathname === "/v1/auth/mfa/enroll") return reply(200, { otpauth_uri: "otpauth://totp/DevMoter:owner?secret=ABC", secret: "ABC", extra: 1 });
      if (url.pathname === "/v1/auth/mfa/confirm") return reply(200, { enabled: true, revoked: 2, token: ROTATED, session: session(true) });
      if (url.pathname === "/v1/auth/mfa/disable") return reply(200, { enabled: false, revoked: 0 });
      if (url.pathname === "/v1/permissions") return reply(200, { grants: [{ id: "g1", subject: { kind: "agent", id: "fast/coder-1" }, effect: "allow", actions: ["read"], resource: { kind: "project", id: "home", module: "fast" }, conditions: { expires_at: 5 }, delegable: false, granted_by: { kind: "user", id: "owner" }, created_at: 1, state: "active", requires_capability: false }, { nope: 1 }], findings: [{ kind: "non_expiring_ai_grant", severity: "medium", grant_id: "g1", subject: { kind: "agent", id: "fast/coder-1" } }], graph: { nodes: [], edges: [] }, history: [{ at: 2, actor: { kind: "user", id: "owner" }, kind: "grant", grant_id: "g1", subject: { kind: "agent", id: "fast/coder-1" } }] });
      if (url.pathname === "/v1/permissions/grant") return reply(200, { grant: { id: "g1", subject: { kind: "agent", id: "fast/coder-1" }, effect: "allow", actions: ["read"], resource: { kind: "project", id: "home", module: "fast" }, conditions: { expires_at: 5 }, delegable: false, granted_by: { kind: "user", id: "owner" }, created_at: 1, state: "active", requires_capability: false } });
      if (url.pathname === "/v1/permissions/revoke") return reply(200, { revoked: ["g1", "g2"] });
      if (url.pathname === "/v1/detection") return reply(200, { scanned_at: 10, scans: [{ source: "dsa_rule.ai_context", target: "repo", coverage: "failed", finding_count: 1, truncated: false }], findings: [{ rule_id: "devmoter.low", source: "s", severity: "low", target: "a", line: null, message: "m", fingerprint: "ab12", key: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", first_seen: 5, disposition: null, secret: "sk-live-nope" }, { rule_id: "devmoter.crit", source: "s", severity: "critical", target: "b", line: 3, message: "m", fingerprint: "cd34", key: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", first_seen: 6, disposition: { fingerprint: "cd34", scope: "repo", rule_id: "devmoter.crit", state: "accepted_risk", reason: "lab", by: { kind: "user", id: "owner" }, at: 7, expires_at: 8 } }, { rule_id: "x" }, { rule_id: "crowdsecurity/ssh-bf", source: "crowdsec", severity: "high", target: "1.2.3.4", line: null, message: "m", fingerprint: "ef56" }], history: [{ at: 7, actor: { kind: "user", id: "owner" }, kind: "mark", fingerprint: "cd34", rule_id: "devmoter.crit", state: "accepted_risk", reason: "lab", expires_at: 8 }], scan_history: [{ at: 10, findings: 2, critical: 1, high: 0, not_clean: 1, new_total: 2, resolved_total: 0, new: ["ab12"], resolved: [] }] });
      if (url.pathname === "/v1/detection/mark" || url.pathname === "/v1/detection/reopen") return reply(200, { ok: true });
      if (url.pathname === "/v1/permissions/check") return reply(200, { decision: { allowed: false, reason: "no_matching_grant" } });
      if (url.pathname === "/v1/vault/status") return reply(200, { initialized: true, locked: false, unlocked_by_me: true, idle_ms: 900000, locks_at: 10, key_generation: 2, key_rotated_at: 5 });
      if (url.pathname === "/v1/vault/secrets" && init.method === "GET") return reply(200, { secrets: [{ id: "sec_1", name: "openai", category: "ai_api_key", created_at: 1, expires_at: 9, revoked_at: null, expired: false, expiring_soon: true, mine: true, reads: 3, last_read_at: 4, value: "sk-leak" }, { id: "sec_far", name: "far", category: "password", created_at: 1, expires_at: 1e300 }, { id: "../x", name: "bad" }] });
      if (url.pathname === "/v1/vault/leases" && init.method === "GET") return reply(200, { leases: [{ id: "lease_1", secret_id: "sec_1", holder: "service:fast", purpose: "chat", destinations: ["https://api.openai.com:443"], operations: ["chat"], expires_at: 8, max_uses: 10, uses: 2, revoked_at: null, state: "active" }, { id: "lease_2", secret_id: "sec_1", holder: "service:fast", purpose: "chat", destinations: [], operations: [], paths: ["/v1/chat"], delivery: "proxy", inject: "x_api_key", expires_at: 8, max_uses: 2, uses: 2, revoked_at: null, state: "used_up" }] });
      if (url.pathname === "/v1/vault/leases" && init.method === "POST") return reply(200, { lease: { id: "lease_3", ...JSON.parse(init.body ?? "{}"), destinations: ["https://api.openai.com:443"], expires_at: 9, uses: 0, state: "active" } });
      if (url.pathname === "/v1/vault/leases/budget") return reply(200, { lease: { id: "lease_1", secret_id: "sec_1", holder: "service:fast", purpose: "chat", destinations: [], operations: [], expires_at: 8, max_uses: JSON.parse(init.body ?? "{}").max_uses, uses: 2, state: "active" } });
      if (url.pathname === "/v1/vault/secrets") return reply(200, { id: "sec_2" });
      if (url.pathname === "/v1/vault/secrets/reveal") {
        const b = JSON.parse(init.body ?? "{}") as { password: string };
        return b.password === "right password!" ? reply(200, { value: "sk-real" }) : reply(401, { error: "invalid-credentials" });
      }
      if (url.pathname === "/v1/vault/secrets/revoke") return reply(200, { revoked: "sec_1", leases_revoked: 1 });
      if (url.pathname === "/v1/vault/rotate") return reply(200, { initialized: true, locked: false, unlocked_by_me: true, key_generation: 3, key_rotated_at: 6 });
      return reply(404, { error: "not-found" });
  }
};

function serve(env: NodeJS.ProcessEnv) {
  const api = createHomeApi({
    root, version: "0.1.0", registry: createModuleRegistry(builtinModules), env, bind: { host: "127.0.0.1", port: 0 },
    fetch: async () => { throw new TypeError("fetch failed"); },
    authFetch: agent
  });
  const server: Server = createServer((req, res) => void api.handle(req, res));
  return server;
}

const env = { DEVMOTER_HOME_AUTH: "required", DEVMOTER_HOME_SECURITY_URL: "http://127.0.0.1:8795", DEVMOTER_HOME_SECURITY_TOKEN_FILE: path.join(root, "api-token") };
const server = serve(env);
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const port = (server.address() as { port: number }).port;
after(() => server.close());

function call(method: string, pathname: string, opts: { cookie?: string; body?: string; origin?: string; type?: string } = {}) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; json: Record<string, unknown> }>((resolve, reject) => {
    const headers: Record<string, string> = { host: `127.0.0.1:${port}` };
    if (opts.cookie) headers.cookie = opts.cookie;
    if (opts.origin) headers.origin = opts.origin;
    if (opts.body !== undefined) headers["content-type"] = opts.type ?? "application/json";
    const req = request({ host: "127.0.0.1", port, method, path: pathname, headers }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, json: body ? (JSON.parse(body) as Record<string, unknown>) : {} }));
    });
    req.on("error", reject);
    req.end(opts.body);
  });
}

const P = "/api/home/v1";
const cookie = `devmoter_home_session=${TOKEN}`;

test("required mode keeps the API closed until sign-in", async () => {
  assert.equal((await call("GET", `${P}/overview`)).status, 401);
  assert.equal((await call("GET", `${P}/health`)).status, 200);
  const status = await call("GET", `${P}/auth/status`);
  assert.deepEqual([status.json.mode, status.json.agent, status.json.configured, status.json.session], ["required", "connected", true, null]);
});

test("FAST workspace requires a live HOME session and fails closed", async () => {
  const route = `${P}/workspaces/fast/sessions`;
  assert.equal((await call("GET", route)).status, 401);
  assert.equal((await call("GET", route, { cookie })).status, 503, "FAST unavailable");
  sessionValid = false;
  try {
    assert.equal((await call("GET", route, { cookie })).status, 401);
  } finally { sessionValid = true; }
  agentDown = true;
  try {
    assert.equal((await call("GET", route, { cookie })).status, 503);
  } finally { agentDown = false; }
});

test("login sets HttpOnly SameSite=Strict cookies and never returns the token", async () => {
  const bad = await call("POST", `${P}/auth/login`, { body: JSON.stringify({ user: "owner", password: "nope" }) });
  assert.equal(bad.status, 401);
  assert.equal(bad.json.error, "invalid-credentials");
  const ok = await call("POST", `${P}/auth/login`, { body: JSON.stringify({ user: "owner", password: "right password!" }) });
  assert.equal(ok.status, 200);
  assert.ok(!JSON.stringify(ok.json).includes(TOKEN));
  const cookies = (ok.headers["set-cookie"] ?? []) as string[];
  assert.equal(cookies.length, 4);
  assert.ok(cookies[0]!.startsWith(`devmoter_home_session=${TOKEN};`));
  for (const c of cookies.slice(0, 2)) assert.match(c, /Path=\/api\/home\/v1\/; HttpOnly; SameSite=Strict/);
  assert.deepEqual(cookies.slice(2).map((c) => c.split(";")[0]), ["devmoter_home_session=", "devmoter_home_device="], "stale Path=/ cookies are cleared");
  for (const c of cookies.slice(2)) assert.match(c, /Path=\/; .*Max-Age=0/);
  assert.match(cookies[1]!, /^devmoter_home_device=home-[A-Za-z0-9_-]+;/);
  const login = seen.findLast((s) => s.path === "/v1/auth/login")!;
  assert.match(JSON.parse(login.body!).device, /^home-/);
  assert.equal(JSON.parse(login.body!).code, undefined);

  await call("POST", `${P}/auth/login`, { body: JSON.stringify({ user: "owner", password: "right password!", code: "123456" }) });
  assert.equal(JSON.parse(seen.findLast((s) => s.path === "/v1/auth/login")!.body!).code, "123456", "a 6-digit code is forwarded");
  await call("POST", `${P}/auth/login`, { body: JSON.stringify({ user: "owner", password: "right password!", code: "12x456" }) });
  assert.equal(JSON.parse(seen.findLast((s) => s.path === "/v1/auth/login")!.body!).code, undefined, "a malformed code is dropped");
});

test("a valid session opens the API; the Auth Center data is filtered", async () => {
  assert.equal((await call("GET", `${P}/overview`, { cookie })).status, 200);
  const st = await call("GET", `${P}/auth/status`, { cookie });
  assert.equal((st.json.session as { user: string }).user, "owner");
  assert.equal(st.json.failedLogins24h, 2);
  const list = await call("GET", `${P}/auth/sessions`, { cookie: `${cookie}; devmoter_home_device=home-xxxxxxxxxxxxxxxxxxxxxx` });
  assert.equal((list.json.sessions as unknown[]).length, 2);
  assert.equal((list.json.sessions as { thisDevice: boolean }[])[1]?.thisDevice, true);
  const act = await call("GET", `${P}/auth/activity`, { cookie });
  assert.deepEqual(Object.keys((act.json.activity as object[])[0] ?? {}).sort(), ["at", "event", "method", "success"]);
  assert.equal((await call("POST", `${P}/auth/revoke`, { cookie, body: JSON.stringify({ others: true }) })).json.revoked, 1);
  const rev = seen.findLast((s) => s.path === "/v1/auth/revoke")!;
  assert.deepEqual(JSON.parse(rev.body!), { all: true, keep_current: true });
});

test("cross-site and non-JSON POSTs are refused", async () => {
  const body = JSON.stringify({ others: true });
  assert.equal((await call("POST", `${P}/auth/revoke`, { cookie, body, origin: "https://evil.example" })).status, 403);
  assert.equal((await call("POST", `${P}/auth/revoke`, { cookie, body, type: "text/plain" })).status, 403);
  assert.equal((await call("POST", `${P}/auth/login`, { body: "x".repeat(5000) })).status, 413);
  assert.equal((await call("POST", `${P}/overview`, { cookie, body: "{}" })).status, 405);
});

test("logout clears the cookie; an invalid or unreachable agent fails closed", async () => {
  const out = await call("POST", `${P}/auth/logout`, { cookie, body: "{}" });
  assert.match(((out.headers["set-cookie"] ?? []) as string[])[0] ?? "", /devmoter_home_session=; .*Max-Age=0/);
  sessionValid = false;
  assert.equal((await call("GET", `${P}/overview`, { cookie })).status, 401);
  sessionValid = true;
  agentDown = true;
  assert.equal((await call("GET", `${P}/overview`, { cookie })).status, 503);
  assert.equal((await call("POST", `${P}/auth/login`, { body: JSON.stringify({ user: "owner", password: "right password!" }) })).status, 503);
  agentDown = false;
});

test("auth off (default) keeps HOME open and never calls the agent for API access", async () => {
  const open = serve({});
  await new Promise<void>((r) => open.listen(0, "127.0.0.1", r));
  const before = seen.length;
  const p = (open.address() as { port: number }).port;
  const status = await new Promise<number>((resolve) => {
    request({ host: "127.0.0.1", port: p, path: `${P}/overview`, headers: { host: `127.0.0.1:${p}` } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); }).end();
  });
  const login = await new Promise<number>((resolve) => {
    request({ host: "127.0.0.1", port: p, method: "POST", path: `${P}/auth/login`, headers: { host: `127.0.0.1:${p}`, "content-type": "application/json" } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); }).end("{}");
  });
  open.close();
  assert.equal(status, 200);
  assert.equal(login, 404, "sign-in is not proxied while auth is off");
  assert.equal(seen.length, before);
});

test("trusted browsers: remembered after a code, sent back with the device id, listed and removable", async () => {
  const last = () => JSON.parse(seen.findLast((x) => x.path === "/v1/auth/login")!.body!) as Record<string, unknown>;
  const dev = "devmoter_home_device=home-xxxxxxxxxxxxxxxxxxxxxx";
  const r = await call("POST", `${P}/auth/login`, { cookie: dev, body: JSON.stringify({ user: "owner", password: "right password!", code: "123456", remember: true }) });
  assert.equal(last().remember_device, true);
  const set = (r.headers["set-cookie"] ?? []) as string[];
  assert.ok(set.some((c) => c.startsWith(`devmoter_home_trusted=${TRUSTED};`) && /HttpOnly; SameSite=Strict; Max-Age=2592000/.test(c)));
  assert.ok(!JSON.stringify(r.json).includes(TRUSTED));

  await call("POST", `${P}/auth/login`, { cookie: dev, body: JSON.stringify({ user: "owner", password: "right password!", remember: true }) });
  assert.equal(last().remember_device, undefined, "remembering needs a code");
  await call("POST", `${P}/auth/login`, { cookie: `${dev}; devmoter_home_trusted=${TRUSTED}`, body: JSON.stringify({ user: "owner", password: "right password!" }) });
  assert.equal(last().device_token, TRUSTED);
  await call("POST", `${P}/auth/login`, { cookie: `devmoter_home_trusted=${TRUSTED}`, body: JSON.stringify({ user: "owner", password: "right password!" }) });
  assert.equal(last().device_token, undefined, "not sent without the device id it is bound to");
  const stale = await call("POST", `${P}/auth/login`, { cookie: `${dev}; devmoter_home_trusted=${STALE}`, body: JSON.stringify({ user: "owner", password: "right password!" }) });
  assert.equal(stale.json.error, "mfa-required");
  assert.match(String(stale.headers["set-cookie"]), /^devmoter_home_trusted=; .*Max-Age=0/);

  const list = await call("GET", `${P}/auth/devices`, { cookie: `${cookie}; ${dev}; devmoter_home_trusted=${TRUSTED}` });
  assert.deepEqual((list.json.devices as { id: string; thisBrowser: boolean }[]).map((d) => [d.id, d.thisBrowser]), [["tdv_1", true], ["tdv_2", false]]);
  assert.ok(!JSON.stringify(list.json).includes("digest"));
  assert.equal((await call("POST", `${P}/auth/devices/remove`, { cookie, body: "{}" })).status, 400);
  const rm = await call("POST", `${P}/auth/devices/remove`, { cookie, body: JSON.stringify({ id: "tdv_2" }) });
  assert.deepEqual([rm.status, rm.json.removed], [200, 1]);
  assert.equal(JSON.parse(seen.findLast((x) => x.path === "/v1/auth/devices/remove")!.body!).id, "tdv_2");
});

test("session calls name this browser's device and suspicious sessions are shown and ended", async () => {
  const dev = "devmoter_home_device=home-xxxxxxxxxxxxxxxxxxxxxx";
  const list = await call("GET", `${P}/auth/sessions`, { cookie: `${cookie}; ${dev}` });
  assert.equal(seen.findLast((x) => x.path === "/v1/auth/sessions")!.headers["x-devmoter-device"], "home-xxxxxxxxxxxxxxxxxxxxxx");
  assert.deepEqual((list.json.sessions as { suspicious: boolean }[]).map((x) => x.suspicious), [false, true]);
  await call("GET", `${P}/auth/sessions`, { cookie });
  assert.equal(seen.findLast((x) => x.path === "/v1/auth/sessions")!.headers["x-devmoter-device"], "missing");
  const rm = await call("POST", `${P}/auth/revoke`, { cookie, body: JSON.stringify({ suspicious: true }) });
  assert.equal(rm.status, 200);
  assert.deepEqual(JSON.parse(seen.findLast((x) => x.path === "/v1/auth/revoke")!.body!), { suspicious: true });
});

test("passkey sign-in sets the same cookies; passkey management is filtered and forwarded", async () => {
  const st = await call("GET", `${P}/auth/status`);
  assert.equal(st.json.passkeyRpId, "localhost");
  assert.deepEqual(st.json.passkeyOrigins, ["http://localhost:8788", "http://localhost:8790"]);
  const opts = await call("POST", `${P}/auth/passkey/options`, { body: "{}" });
  assert.deepEqual(opts.json, { publicKey: { challenge: "Y2hhbGxlbmdl", rpId: "localhost" } });
  const answer = { id: "Y3JlZA", clientData: "Y2Q", authenticatorData: "YWQ", signature: "c2ln" };
  assert.equal((await call("POST", `${P}/auth/passkey/login`, { body: JSON.stringify({ ...answer, signature: "bad" }) })).status, 401);
  assert.equal((await call("POST", `${P}/auth/passkey/login`, { body: JSON.stringify({ ...answer, id: "not base64!" }) })).status, 400);
  const ok = await call("POST", `${P}/auth/passkey/login`, { body: JSON.stringify(answer) });
  assert.equal(ok.status, 200);
  assert.equal((ok.json.session as { method: string }).method, "passkey");
  assert.ok(!JSON.stringify(ok.json).includes(TOKEN));
  const cookies = (ok.headers["set-cookie"] ?? []) as string[];
  assert.ok(cookies[0]!.startsWith(`devmoter_home_session=${TOKEN};`));
  assert.match(cookies[1]!, /^devmoter_home_device=home-/);
  const fwd = JSON.parse(seen.findLast((x) => x.path === "/v1/auth/passkey/login")!.body!);
  assert.deepEqual(Object.keys(fwd).sort(), ["authenticator_data", "client_data", "device", "id", "signature"]);
  assert.equal((await call("POST", `${P}/auth/passkey/login`, { body: JSON.stringify(answer), origin: "https://evil.example" })).status, 403);

  assert.equal((await call("GET", `${P}/auth/passkeys`)).status, 401);
  const list = await call("GET", `${P}/auth/passkeys`, { cookie });
  assert.deepEqual(list.json.passkeys, [{ id: "cred1", name: "Laptop", createdAt: new Date(1).toISOString(), lastUsedAt: "", synced: true }]);
  const reg = await call("POST", `${P}/auth/passkeys/register/options`, { cookie, body: "{}" });
  assert.equal((reg.json.publicKey as { challenge: string }).challenge, "Y2g");
  const added = await call("POST", `${P}/auth/passkeys/register`, { cookie, body: JSON.stringify({ id: "Y3JlZA", clientData: "Y2Q", attestation: "YXR0", name: "Phone" }) });
  assert.deepEqual(added.json, { ok: true });
  assert.deepEqual(JSON.parse(seen.findLast((x) => x.path === "/v1/auth/passkeys/register")!.body!), { id: "Y3JlZA", client_data: "Y2Q", attestation: "YXR0", name: "Phone" });
  const removed = await call("POST", `${P}/auth/passkeys/remove`, { cookie, body: JSON.stringify({ id: "cred1" }) });
  assert.deepEqual(removed.json, { removed: 1, revoked: 2 });
});

test("Detection Center data is filtered and dispositions are validated before they reach the agent", async () => {
  assert.equal((await call("GET", `${P}/auth/detection`)).status, 401);
  const list = await call("GET", `${P}/auth/detection`, { cookie });
  assert.equal(list.status, 200);
  const d = list.json as unknown as HomeDetection;
  assert.deepEqual(d.findings.map((f) => f.fingerprint), ["cd34", "ab12"], "findings without a key or malformed are dropped, highest severity first");
  assert.deepEqual(d.findings[0]!.disposition, { state: "accepted_risk", reason: "lab", by: "user:owner", at: new Date(7).toISOString(), expiresAt: new Date(8).toISOString() });
  assert.equal(d.findings[1]!.firstSeen, new Date(5).toISOString());
  assert.equal(d.coverage[0]!.coverage, "failed");
  assert.deepEqual(d.scans[0], { at: new Date(10).toISOString(), findings: 2, critical: 1, high: 0, notClean: 1, newTotal: 2, resolvedTotal: 0 });
  assert.equal(d.history[0]!.actor, "user:owner");
  assert.ok(!JSON.stringify(d).includes("sk-live-nope"), "only the listed fields pass");

  const good = { key: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", state: "false_positive", reason: " test fixture ", days: 365 };
  assert.equal((await call("POST", `${P}/auth/detection/mark`, { cookie, body: JSON.stringify(good) })).status, 200);
  assert.deepEqual(JSON.parse(seen.findLast((x) => x.path === "/v1/detection/mark")!.body!), { key: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", state: "false_positive", reason: "test fixture", days: 365 });
  const before = seen.length;
  for (const bad of [
    { ...good, state: "accepted_risk" },
    { ...good, state: "ignored" },
    { ...good, days: 0 },
    { ...good, reason: "  " },
    { ...good, reason: "a\u0007b" },
    { ...good, reason: "x".repeat(501) },
    { ...good, key: "../x" },
    { ...good, key: "ab12" }
  ]) {
    assert.equal((await call("POST", `${P}/auth/detection/mark`, { cookie, body: JSON.stringify(bad) })).status, 400, JSON.stringify(bad));
  }
  assert.equal((await call("POST", `${P}/auth/detection/reopen`, { cookie, body: JSON.stringify({ key: "ZZ" }) })).status, 400);
  assert.equal(seen.length, before, "rejected input never reaches the agent");
  assert.equal((await call("POST", `${P}/auth/detection/reopen`, { cookie, body: JSON.stringify({ key: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }) })).status, 200);
});

test("Permission Center data is filtered and changes are validated before they reach the agent", async () => {
  assert.equal((await call("GET", `${P}/auth/permissions`)).status, 401);
  const list = await call("GET", `${P}/auth/permissions`, { cookie });
  assert.equal(list.status, 200);
  assert.deepEqual(list.json.grants, [{
    id: "g1", subject: "agent:fast/coder-1", effect: "allow", actions: ["read"], resource: "project:home in module fast", grantedBy: "user:owner",
    parent: "", state: "active", delegable: false, createdAt: new Date(1).toISOString(), expiresAt: new Date(5).toISOString(), revokedAt: ""
  }]);
  assert.deepEqual(list.json.findings, [{ kind: "non_expiring_ai_grant", severity: "medium", grantId: "g1", subject: "agent:fast/coder-1" }]);
  assert.equal((list.json.history as { actor: string }[])[0]!.actor, "user:owner");
  assert.equal((list.json.history as { subject: string }[])[0]!.subject, "agent:fast/coder-1");

  const good = { subject: { kind: "agent", id: "fast/coder-1" }, actions: ["read"], resource: { kind: "project", id: "*" }, effect: "deny", ttlMs: 3600000 };
  const granted = await call("POST", `${P}/auth/permissions/grant`, { cookie, body: JSON.stringify(good) });
  assert.equal(granted.status, 200);
  assert.deepEqual(JSON.parse(seen.findLast((x) => x.path === "/v1/permissions/grant")!.body!), {
    subject: good.subject, actions: ["read"], resource: good.resource, effect: "deny", ttl_ms: 3600000
  });
  const long = "鍵\n".repeat(8000);
  assert.equal((await call("POST", `${P}/auth/vault/secrets`, { cookie, body: JSON.stringify({ name: "pem", category: "encryption_key", value: long }) })).status, 200, "a long multi-byte value fits");
  assert.equal(JSON.parse(seen.findLast((x) => x.path === "/v1/vault/secrets" && x.method === "POST")!.body!).value, long);
  for (const bad of [
    { ...good, subject: { kind: "Agent!", id: "x" } },
    { ...good, actions: ["read; drop"] },
    { ...good, actions: [] },
    { ...good, resource: { kind: "project", id: "a b" } },
    { ...good, ttlMs: -1 }
  ]) {
    const before = seen.length;
    assert.equal((await call("POST", `${P}/auth/permissions/grant`, { cookie, body: JSON.stringify(bad) })).status, 400);
    assert.equal(seen.length, before, "rejected before the agent");
  }
  const revoked = await call("POST", `${P}/auth/permissions/revoke`, { cookie, body: JSON.stringify({ subject: good.subject }) });
  assert.deepEqual(revoked.json, { revoked: 2 });
  assert.equal((await call("POST", `${P}/auth/permissions/revoke`, { cookie, body: JSON.stringify({ id: "../x" }) })).status, 400);
  const check = await call("POST", `${P}/auth/permissions/check`, { cookie, body: JSON.stringify({ subject: good.subject, action: "read", resource: good.resource }) });
  assert.deepEqual(check.json, { allowed: false, reason: "no_matching_grant" });
  assert.equal(JSON.parse(seen.findLast((x) => x.path === "/v1/permissions/check")!.body!).mfa, false);
  await call("POST", `${P}/auth/permissions/check`, { cookie, body: JSON.stringify({ subject: good.subject, action: "read", resource: { kind: "audit_log", id: "x" }, mfa: true }) });
  assert.equal(JSON.parse(seen.findLast((x) => x.path === "/v1/permissions/check")!.body!).mfa, true);
});

test("Vault data is filtered, values only come back from reveal, and inputs are checked before the agent", async () => {
  assert.equal((await call("GET", `${P}/auth/vault`)).status, 401);
  const v = await call("GET", `${P}/auth/vault`, { cookie });
  assert.equal(v.status, 200);
  assert.equal(JSON.stringify(v.json).includes("sk-leak"), false, "values never pass through listings");
  assert.deepEqual(v.json.status, { initialized: true, locked: false, unlockedByMe: true, locksAt: new Date(10).toISOString(), idleMs: 900000, keyGeneration: 2, keyRotatedAt: new Date(5).toISOString() });
  assert.deepEqual((v.json.secrets as unknown[]).length, 2);
  assert.equal((v.json.secrets as { expiresAt: string }[])[1]!.expiresAt, "", "an unrepresentable date does not break the list");
  assert.equal((v.json.secrets as { expiringSoon: boolean }[])[0]!.expiringSoon, true);
  assert.deepEqual((v.json.leases as { destinations: string[] }[])[0]!.destinations, ["https://api.openai.com:443"]);

  const added = await call("POST", `${P}/auth/vault/secrets`, { cookie, body: JSON.stringify({ name: " openai ", category: "ai_api_key", value: "sk-new", expiresAt: 99 }) });
  assert.deepEqual(added.json, { id: "sec_2" });
  assert.deepEqual(JSON.parse(seen.findLast((x) => x.path === "/v1/vault/secrets" && x.method === "POST")!.body!), { name: "openai", category: "ai_api_key", value: "sk-new", expires_at: 99 });
  for (const bad of [
    { name: "", category: "ai_api_key", value: "x" },
    { name: "a\u0007", category: "ai_api_key", value: "x" },
    { name: "a", category: "nope", value: "x" },
    { name: "a", category: "password", value: "" },
    { name: "a", category: "password", value: "x", expiresAt: -1 },
    { name: "a", category: "password", value: "x", expiresAt: 9e15 }
  ]) {
    const before = seen.length;
    assert.equal((await call("POST", `${P}/auth/vault/secrets`, { cookie, body: JSON.stringify(bad) })).status, 400);
    assert.equal(seen.length, before, "rejected before the agent");
  }

  assert.equal((await call("POST", `${P}/auth/vault/secrets/reveal`, { cookie, body: JSON.stringify({ id: "sec_1" }) })).status, 400, "password required");
  assert.equal((await call("POST", `${P}/auth/vault/secrets/reveal`, { cookie, body: JSON.stringify({ id: "sec_1", password: "right password!", code: "12ab" }) })).status, 400);
  assert.equal((await call("POST", `${P}/auth/vault/secrets/reveal`, { cookie, body: JSON.stringify({ id: "sec_1", password: "wrong" }) })).status, 401);
  const shown = await call("POST", `${P}/auth/vault/secrets/reveal`, { cookie, body: JSON.stringify({ id: "sec_1", password: "right password!", code: "123456" }) });
  assert.deepEqual(shown.json, { value: "sk-real" });
  assert.equal(JSON.parse(seen.findLast((x) => x.path === "/v1/vault/secrets/reveal")!.body!).code, "123456");

  const rotated = await call("POST", `${P}/auth/vault/rotate`, { cookie, body: JSON.stringify({ password: "right password!", passphrase: "pass phrase" }) });
  assert.equal((rotated.json as { keyGeneration: number }).keyGeneration, 3);
  assert.equal((await call("POST", `${P}/auth/vault/rotate`, { cookie, body: JSON.stringify({ password: "right password!" }) })).status, 400, "passphrase required");
  const revoked = await call("POST", `${P}/auth/vault/secrets/revoke`, { cookie, body: JSON.stringify({ id: "sec_1" }) });
  assert.deepEqual(revoked.json, { leasesRevoked: 1 });
  assert.equal((await call("POST", `${P}/auth/vault/leases/revoke`, { cookie, body: JSON.stringify({ id: "../x" }) })).status, 400);

  const leases = (await call("GET", `${P}/auth/vault`, { cookie })).json as { leases: { state: string; paths: string[]; inject: string; delivery: string }[] };
  assert.deepEqual(leases.leases.map((l) => l.state), ["active", "exhausted"]);
  assert.deepEqual([leases.leases[1]!.paths, leases.leases[1]!.inject, leases.leases[0]!.delivery], [["/v1/chat"], "x_api_key", "proxy"]);

  const lease = { secretId: "sec_1", holder: "service:fast", purpose: "chat", destinations: ["https://api.openai.com"], operations: ["chat"], paths: ["/v1/chat/completions"], ttlMinutes: 60, maxUses: 100, inject: "bearer" };
  const granted = await call("POST", `${P}/auth/vault/leases`, { cookie, body: JSON.stringify(lease) });
  assert.equal((granted.json as { lease: { id: string; state: string } }).lease.id, "lease_3");
  const sent = JSON.parse(seen.findLast((x) => x.path === "/v1/vault/leases" && x.body)!.body!);
  assert.deepEqual(sent, { secret_id: "sec_1", holder: "service:fast", purpose: "chat", destinations: ["https://api.openai.com"], operations: ["chat"], paths: ["/v1/chat/completions"], ttl_minutes: 60, max_uses: 100, inject: "bearer", delivery: "proxy" });
  await call("POST", `${P}/auth/vault/leases`, { cookie, body: JSON.stringify({ ...lease, paths: [] }) });
  assert.equal(JSON.parse(seen.findLast((x) => x.path === "/v1/vault/leases" && x.body)!.body!).paths, null, "no paths means any path");
  const before = seen.length;
  for (const bad of [{ holder: "user:me" }, { holder: "service:" }, { purpose: " " }, { destinations: [] }, { destinations: ["ftp://x"] }, { destinations: ["https://api.openai.com/v1"] }, { destinations: ["https://a.com?x=1"] }, { destinations: ["https://u@a.com"] }, { operations: ["a b"] }, { paths: ["v1"] }, { paths: ["/a?b"] }, { ttlMinutes: 0 }, { ttlMinutes: 1441 }, { maxUses: 1001 }, { maxUses: 1.5 }, { inject: "cookie" }, { secretId: "../x" }]) {
    assert.equal((await call("POST", `${P}/auth/vault/leases`, { cookie, body: JSON.stringify({ ...lease, ...bad }) })).status, 400, JSON.stringify(bad));
  }
  assert.equal(seen.length, before, "rejected before the agent");
  const budget = await call("POST", `${P}/auth/vault/leases/budget`, { cookie, body: JSON.stringify({ id: "lease_1", maxUses: 50 }) });
  assert.equal((budget.json as { lease: { maxUses: number } }).lease.maxUses, 50);
  assert.deepEqual(JSON.parse(seen.findLast((x) => x.path === "/v1/vault/leases/budget")!.body!), { id: "lease_1", max_uses: 50 });
  for (const bad of [{ id: "lease_1", maxUses: 0 }, { id: "lease_1" }, { id: "../x", maxUses: 5 }]) {
    assert.equal((await call("POST", `${P}/auth/vault/leases/budget`, { cookie, body: JSON.stringify(bad) })).status, 400);
  }
});

test("authenticator-app setup is relayed and its inputs are checked before the agent", async () => {
  assert.equal((await call("GET", `${P}/auth/mfa`)).status, 401);
  assert.deepEqual((await call("GET", `${P}/auth/mfa`, { cookie })).json, { enabled: false, pending: true });
  const before = seen.length;
  for (const [path, body] of [["enroll", {}], ["confirm", { code: "12345" }], ["disable", { password: "pw" }], ["disable", { code: "123456" }]] as const) {
    assert.equal((await call("POST", `${P}/auth/mfa/${path}`, { cookie, body: JSON.stringify(body) })).status, 400);
  }
  assert.equal(seen.length, before, "nothing invalid reaches the agent");
  const enrolled = await call("POST", `${P}/auth/mfa/enroll`, { cookie, body: JSON.stringify({ password: "pw", code: "999999" }) });
  assert.deepEqual(enrolled.json, { otpauthUri: "otpauth://totp/DevMoter:owner?secret=ABC", secret: "ABC" });
  assert.deepEqual(JSON.parse(seen.findLast((x) => x.path === "/v1/auth/mfa/enroll")!.body!), { password: "pw" });
  const confirmed = await call("POST", `${P}/auth/mfa/confirm`, { cookie, body: JSON.stringify({ code: "123456" }) });
  assert.deepEqual([confirmed.json.enabled, confirmed.json.revoked, typeof (confirmed.json.session as { id: string }).id], [true, 2, "string"]);
  assert.ok(!JSON.stringify(confirmed.json).includes(ROTATED), "the new token stays out of the body");
  assert.ok(((confirmed.headers["set-cookie"] ?? []) as string[])[0]!.startsWith(`devmoter_home_session=${ROTATED};`));
  assert.deepEqual(JSON.parse(seen.findLast((x) => x.path === "/v1/auth/mfa/confirm")!.body!), { code: "123456" });
  await call("POST", `${P}/auth/mfa/disable`, { cookie, body: JSON.stringify({ password: "pw", code: "123456" }) });
  assert.deepEqual(JSON.parse(seen.findLast((x) => x.path === "/v1/auth/mfa/disable")!.body!), { password: "pw", code: "123456" });
});

test("an old session token is rotated on the status check and the new one is set only as a cookie", async () => {
  const quiet = await call("GET", `${P}/auth/status`, { cookie });
  assert.equal(quiet.headers["set-cookie"], undefined, "nothing to rotate yet");
  rotateTo = ROTATED;
  try {
    const st = await call("GET", `${P}/auth/status`, { cookie });
    assert.ok(st.json.session);
    assert.ok(!JSON.stringify(st.json).includes(ROTATED));
    const set = st.headers["set-cookie"] as string[] | string;
    assert.ok((Array.isArray(set) ? set[0]! : set).startsWith(`devmoter_home_session=${ROTATED};`));
    const fwd = seen.findLast((x) => x.path === "/v1/auth/rotate")!;
    assert.equal((fwd.headers as Record<string, string>)["x-devmoter-passive"], "1", "rotation is not counted as use");
  } finally {
    rotateTo = null;
  }
});

test("the first cookie of a name wins, so HOME's own path-scoped cookie beats a stale Path=/ one", () => {
  const c = parseCookies("devmoter_home_session=new; devmoter_home_device=home-a; devmoter_home_session=old; devmoter_home_device=home-b; x=1");
  assert.deepEqual([c.get("devmoter_home_session"), c.get("devmoter_home_device"), c.get("x")], ["new", "home-a", "1"]);
});
