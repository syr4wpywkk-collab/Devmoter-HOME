import type { IncomingMessage, ServerResponse } from "node:http";
import { isJsonRequest, matchesHomeBrowserOrigin } from "./public-origin.ts";
import { createHash, randomBytes } from "node:crypto";
import { DETECTION_DISPOSITIONS, DETECTION_MAX_DAYS, DETECTION_MAX_REASON, type DetectionChange, type DetectionDisposition, type DetectionFinding, type DetectionMark, type DetectionScanRecord, HOME_API_PREFIX, type HomeAuthMode, type HomeDetection, type HomeAuthSession, type HomeAuthStatus, type HomeLoginActivity, type HomePasskey, type HomePermissionChange, type HomePermissionFinding, type HomePermissionGrant, type HomePermissions, type HomeTrustedDevice, type HomeVaultLease, type HomeVaultSecret, type HomeVaultStatus, VAULT_CATEGORIES, type VaultCategory } from "@devmoter/contracts";
import { sendJson } from "./http.ts";
import { parseLoopbackUrl } from "./loopback.ts";
import { ConfigError, HOME_AUTH_ENV } from "./config.ts";
import { parseFinding, readCapped, readToken, SECURITY_URL_ENV } from "./security-agent.ts";

export { HOME_AUTH_ENV };
export const SESSION_COOKIE = "devmoter_home_session";
export const DEVICE_COOKIE = "devmoter_home_device";
export const TRUSTED_COOKIE = "devmoter_home_trusted";
const MAX_BODY = 4 * 1024;
const DEVICE_MAX_AGE_S = 400 * 24 * 60 * 60;
const TRUSTED_MAX_AGE_S = 30 * 24 * 60 * 60;
const TOKEN = /^dsasess_[A-Za-z0-9_-]{16,128}$/;
const DEVICE = /^home-[A-Za-z0-9_-]{16,59}$/;
const TRUSTED = /^dsadev_[0-9a-f]{64}$/;
const B64URL = /^[A-Za-z0-9_-]{1,8000}$/;
const b64 = (v: unknown) => (typeof v === "string" && B64URL.test(v) ? v : undefined);

export type AuthFetcher = (
  url: URL,
  init: { method: "GET" | "POST"; signal: AbortSignal; redirect: "manual"; headers: Record<string, string>; body?: string }
) => Promise<Response>;

type AgentReply = { status: number; body: Record<string, unknown> } | { status: "unreachable" };

export function readAuthMode(env: NodeJS.ProcessEnv): HomeAuthMode {
  const configured = (env[HOME_AUTH_ENV] ?? "").trim();
  if (configured === "required") return "required";
  if (configured === "" || configured === "off") return "off";
  throw new ConfigError(`${HOME_AUTH_ENV} must be off or required.`);
}

/** First value wins: browsers send the cookie with the longest matching path first (RFC 6265 5.4), so
 * HOME's own `Path=/api/home/v1/` cookie wins over a stale same-name `Path=/` one; cookies ignore ports,
 * so another HOME on the same host can leave one behind. */
export function parseCookies(header: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    const name = part.slice(0, i).trim();
    if (i > 0 && !out.has(name)) out.set(name, part.slice(i + 1).trim());
  }
  return out;
}

const MAX_DATE_MS = 8.64e15;
const iso = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= MAX_DATE_MS ? new Date(v).toISOString() : "");
const str = (v: unknown, max = 120) => (typeof v === "string" ? v.slice(0, max) : "");
const KIND = /^[a-z_]{1,32}$/;
const PRINCIPAL_ID = /^[A-Za-z0-9._@/*:-]{1,128}$/;
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});
const principal = (v: unknown) => {
  const r = rec(v);
  return typeof r.kind === "string" && typeof r.id === "string" ? `${str(r.kind, 32)}:${str(r.id, 128)}` : "";
};
/** Browser `{kind,id}` → agent `{kind,id}`, or undefined when malformed. */
const principalInput = (v: unknown) => {
  const r = rec(v);
  return typeof r.kind === "string" && KIND.test(r.kind) && typeof r.id === "string" && PRINCIPAL_ID.test(r.id) ? { kind: r.kind, id: r.id } : undefined;
};
const STATES = new Set(["active", "expired", "revoked"]);
const DETECTION_KEY = /^[0-9a-f]{32}$/;
const MAX_DETECTION_BYTES = 4 * 1024 * 1024;
const disposition = (v: unknown): DetectionDisposition | null => ((DETECTION_DISPOSITIONS as readonly unknown[]).includes(v) ? (v as DetectionDisposition) : null);
const SEVERITY_RANK = ["info", "low", "medium", "high", "critical"];

function parseDetection(b: Record<string, unknown>): HomeDetection {
  const findings = (Array.isArray(b.findings) ? b.findings : []).slice(0, 1000).flatMap((v): DetectionFinding[] => {
    const f = parseFinding(v);
    if (!f) return [];
    const r = rec(v);
    const m = rec(r.disposition);
    const state = disposition(m.state);
    const mark: DetectionMark | null = state ? { state, reason: str(m.reason, DETECTION_MAX_REASON), by: principal(m.by), at: iso(m.at), expiresAt: iso(m.expires_at) } : null;
    return typeof r.key === "string" && DETECTION_KEY.test(r.key) ? [{ ...f, key: r.key, firstSeen: iso(r.first_seen), disposition: mark }] : [];
  });
  findings.sort((a, b) => SEVERITY_RANK.indexOf(b.severity) - SEVERITY_RANK.indexOf(a.severity));
  return {
    scannedAt: iso(b.scanned_at) || null,
    coverage: (Array.isArray(b.scans) ? b.scans : []).slice(0, 100).flatMap((v) => {
      const r = rec(v);
      const coverage = ["not_scanned", "scanning", "scanned", "failed", "stale"].includes(r.coverage as string) ? (r.coverage as HomeDetection["coverage"][number]["coverage"]) : null;
      return coverage ? [{ source: str(r.source, 40), target: str(r.target, 300), coverage, findingCount: whole(r.finding_count), truncated: r.truncated === true }] : [];
    }),
    findings,
    history: (Array.isArray(b.history) ? b.history : []).slice(0, 200).map((v): DetectionChange => {
      const r = rec(v);
      return { at: iso(r.at), actor: principal(r.actor), kind: r.kind === "reopen" ? "reopen" : "mark", fingerprint: str(r.fingerprint, 64), ruleId: str(r.rule_id, 120), state: disposition(r.state), reason: str(r.reason, DETECTION_MAX_REASON), expiresAt: iso(r.expires_at) };
    }),
    scans: (Array.isArray(b.scan_history) ? b.scan_history : []).slice(0, 100).map((v): DetectionScanRecord => {
      const r = rec(v);
      return { at: iso(r.at), findings: whole(r.findings), critical: whole(r.critical), high: whole(r.high), notClean: whole(r.not_clean), newTotal: whole(r.new_total), resolvedTotal: whole(r.resolved_total) };
    })
  };
}
function parseGrant(v: unknown): HomePermissionGrant | null {
  const r = rec(v);
  if (typeof r.id !== "string") return null;
  const res = rec(r.resource);
  const scope = `${typeof res.module === "string" ? ` in module ${str(res.module, 64)}` : ""}${typeof res.project === "string" ? ` in project ${str(res.project, 64)}` : ""}`;
  return {
    id: str(r.id, 80),
    subject: principal(r.subject),
    effect: r.effect === "deny" ? "deny" : "allow",
    actions: (Array.isArray(r.actions) ? r.actions : []).filter((a): a is string => typeof a === "string").slice(0, 16),
    resource: `${str(res.kind, 32)}:${str(res.id, 128)}${scope}`,
    grantedBy: principal(r.granted_by),
    parent: str(r.parent, 80),
    state: typeof r.state === "string" && STATES.has(r.state) ? (r.state as HomePermissionGrant["state"]) : "revoked",
    delegable: r.delegable === true,
    createdAt: iso(r.created_at),
    expiresAt: iso(rec(r.conditions).expires_at),
    revokedAt: iso(r.revoked_at)
  };
}

const VAULT_ID = /^[A-Za-z0-9_-]{1,80}$/;
const CODE = /^\d{6,8}$/;
const LEASE_STATES = new Set(["active", "expired", "exhausted", "revoked"]);
const INJECTS = new Set(["bearer", "x_api_key", "x_goog_api_key"]);
const HOLDER = /^service:[A-Za-z0-9._/-]{1,128}$/;
const OPERATION = /^[A-Za-z0-9._:-]{1,64}$/;
const intIn = (v: unknown, min: number, max: number) => (typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : undefined);
const textList = (v: unknown, min: number, max: number, ok: (s: string) => boolean) =>
  Array.isArray(v) && v.length >= min && v.length <= max && v.every((s) => typeof s === "string" && ok(s)) ? (v as string[]) : undefined;
const CATEGORIES = new Set<string>(VAULT_CATEGORIES);
const whole = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : 0);
const secretText = (v: unknown, max: number) => (typeof v === "string" && v.length > 0 && v.length <= max ? v : undefined);

export function parseVaultStatus(v: unknown): HomeVaultStatus {
  const r = rec(v);
  return {
    initialized: r.initialized === true,
    locked: r.locked !== false,
    unlockedByMe: r.unlocked_by_me === true,
    locksAt: iso(r.locks_at),
    idleMs: whole(r.idle_ms),
    keyGeneration: typeof r.key_generation === "number" && Number.isInteger(r.key_generation) ? r.key_generation : null,
    keyRotatedAt: iso(r.key_rotated_at)
  };
}

export function parseVaultSecret(v: unknown): HomeVaultSecret | null {
  const r = rec(v);
  if (typeof r.id !== "string" || !VAULT_ID.test(r.id)) return null;
  return {
    id: r.id,
    name: str(r.name, 100),
    category: typeof r.category === "string" && CATEGORIES.has(r.category) ? (r.category as VaultCategory) : "user_defined",
    createdAt: iso(r.created_at),
    expiresAt: iso(r.expires_at),
    revokedAt: iso(r.revoked_at),
    expired: r.expired === true,
    expiringSoon: r.expiring_soon === true,
    mine: r.mine === true,
    reads: whole(r.reads),
    lastReadAt: iso(r.last_read_at)
  };
}

export function parseVaultLease(v: unknown): HomeVaultLease | null {
  const r = rec(v);
  if (typeof r.id !== "string" || !VAULT_ID.test(r.id)) return null;
  const list = (x: unknown, max: number) => (Array.isArray(x) ? x : []).filter((s): s is string => typeof s === "string").slice(0, 8).map((s) => s.slice(0, max));
  return {
    id: r.id,
    secretId: str(r.secret_id, 80),
    holder: str(r.holder, 160),
    purpose: str(r.purpose, 200),
    destinations: list(r.destinations, 256),
    operations: list(r.operations, 64),
    paths: (Array.isArray(r.paths) ? r.paths : []).filter((s): s is string => typeof s === "string").slice(0, 16).map((s) => s.slice(0, 256)),
    delivery: r.delivery === "value" ? "value" : "proxy",
    inject: typeof r.inject === "string" && INJECTS.has(r.inject) ? (r.inject as HomeVaultLease["inject"]) : "bearer",
    expiresAt: iso(r.expires_at),
    maxUses: whole(r.max_uses),
    uses: whole(r.uses),
    // The agent calls a lease with no uses left `used_up`.
    state: r.state === "used_up" ? "exhausted" : typeof r.state === "string" && LEASE_STATES.has(r.state) ? (r.state as HomeVaultLease["state"]) : "revoked"
  };
}

function parseSession(v: unknown, device: string | null): HomeAuthSession | null {
  if (!v || typeof v !== "object") return null;
  const s = v as Record<string, unknown>;
  const state = s.state === "active" || s.state === "expired" || s.state === "revoked" ? s.state : null;
  if (typeof s.id !== "string" || typeof s.user !== "string" || !state) return null;
  return {
    id: str(s.id),
    user: str(s.user, 64),
    method: str(s.method, 32),
    mfa: s.mfa === true,
    thisDevice: device !== null && s.device_id === device,
    issuedAt: iso(s.issued_at),
    expiresAt: iso(s.expires_at),
    lastSeen: iso(s.last_seen),
    state,
    current: s.current === true,
    suspicious: typeof s.suspicious === "string"
  };
}

/** Same-site browser requests only: a cross-site form or fetch cannot carry JSON with a matching Origin. */
function sameOrigin(req: IncomingMessage): boolean {
  // Retain the existing origin-less JSON CLI contract, but reject foreign browser contexts.
  return isJsonRequest(req) && matchesHomeBrowserOrigin(req, true);
}

/** Fits a vault value of MAX_VAULT_VALUE characters even when every one is JSON-escaped. */
const MAX_VAULT_BODY = 128 * 1024;
const MAX_VAULT_VALUE = 16 * 1024;

async function readBody(req: IncomingMessage, max = MAX_BODY): Promise<string | null> {
  if (Number(req.headers["content-length"] ?? 0) > max) return null;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > max) return null;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export interface HomeAuth {
  mode: HomeAuthMode;
  /** For mode "required": the caller's valid session, "none" (401) or "unavailable" (503, fail closed). */
  check(req: IncomingMessage): Promise<HomeAuthSession | "none" | "unavailable">;
  /** Internal continuation check only, after a successful browser session check. */
  checkWorkspaceSession?(original: HomeAuthSession, device: string): Promise<200 | 401 | 403 | 503>;
  mintFastRead(req: IncomingMessage, threadId: string): Promise<{ ticket: string } | { status: number }>;
  mintFastSend(req: IncomingMessage, threadId: string, requestId: string, text: string): Promise<{ ticket: string } | { status: number }>;
  mintFastInterrupt(req: IncomingMessage, threadId: string, turnId: string): Promise<{ ticket: string } | { status: number }>;
  mintFastAccept(req: IncomingMessage, threadId: string, turnId: string, approvalId: string): Promise<{ ticket: string } | { status: number }>;
  mintFastDecline(req: IncomingMessage, threadId: string, turnId: string, approvalId: string): Promise<{ ticket: string } | { status: number }>;
  /** Handles `<prefix>/auth/*`; `sub` is the part after `/auth`. */
  handle(req: IncomingMessage, res: ServerResponse, sub: string): Promise<void>;
}

/**
 * HOME login on top of the Security Agent's `/v1/auth` API. HOME holds no
 * password or session state itself: it forwards to the agent with the
 * owner-only API token and keeps the session token in an HttpOnly,
 * SameSite=Strict cookie the UI never sees.
 */
export function createHomeAuth(env: NodeJS.ProcessEnv, fetcher: AuthFetcher = (url, init) => fetch(url, init), timeoutMs = 3000): HomeAuth {
  const mode = readAuthMode(env);

  async function agent(
    method: "GET" | "POST",
    path: string,
    session: string | null,
    body?: string,
    passive = false,
    device: string | null = null
  ): Promise<AgentReply | "not-connected"> {
    if (!env[SECURITY_URL_ENV]) return "not-connected";
    const base = parseLoopbackUrl(env[SECURITY_URL_ENV]);
    const token = base ? await readToken(env) : null;
    if (!base || !token) return { status: "unreachable" };
    const headers: Record<string, string> = { accept: "application/json", authorization: `Bearer ${token}` };
    if (session) headers["x-devmoter-session"] = session;
    if (passive) headers["x-devmoter-passive"] = "1";
    // The agent ends a session presented from another browser than it was opened in;
    // a session cookie without the browser's device cookie counts as another browser.
    if (session) headers["x-devmoter-device"] = device ?? "missing";
    if (body !== undefined) headers["content-type"] = "application/json";
    try {
      const response = await fetcher(new URL(path, base), { method, signal: AbortSignal.timeout(timeoutMs), redirect: "manual", headers, body });
      // The Detection Center lists up to 1000 findings with their reasons; everything else is small.
      const text = await readCapped(response, path === "/v1/detection" ? MAX_DETECTION_BYTES : undefined);
      const parsed: unknown = text ? JSON.parse(text) : null;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { status: "unreachable" };
      return { status: response.status, body: parsed as Record<string, unknown> };
    } catch {
      return { status: "unreachable" };
    }
  }

  const cookies = (req: IncomingMessage) => parseCookies(req.headers.cookie);
  const sessionToken = (req: IncomingMessage) => {
    const v = cookies(req).get(SESSION_COOKIE);
    return v && TOKEN.test(v) ? v : null;
  };
  const deviceId = (req: IncomingMessage) => {
    const v = cookies(req).get(DEVICE_COOKIE);
    return v && DEVICE.test(v) ? v : null;
  };
  const trustedToken = (req: IncomingMessage) => {
    const v = cookies(req).get(TRUSTED_COOKIE);
    return v && TRUSTED.test(v) ? v : null;
  };
  const secure = (req: IncomingMessage) => (req.headers["x-forwarded-proto"] === "https" ? "; Secure" : "");
  const cookie = (req: IncomingMessage, name: string, value: string, maxAge: number) =>
    `${name}=${value}; Path=${HOME_API_PREFIX}/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure(req)}`;

  async function current(req: IncomingMessage): Promise<{ session: HomeAuthSession; failed: number | null } | "none" | "unavailable"> {
    const token = sessionToken(req);
    if (!token) return "none";
    // Automatic refreshes (`X-DevMoter-Background: 1`) must not keep an unattended session alive.
    const reply = await agent("GET", "/v1/auth/session", token, undefined, req.headers["x-devmoter-background"] === "1", deviceId(req));
    if (reply === "not-connected" || reply.status === "unreachable" || reply.status >= 500) return "unavailable";
    if (reply.status !== 200) return "none";
    const session = parseSession(reply.body.session, deviceId(req));
    if (!session) return "unavailable";
    const failed = typeof reply.body.failed_logins_24h === "number" ? reply.body.failed_logins_24h : null;
    return { session, failed };
  }

  async function check(req: IncomingMessage) {
    const c = await current(req);
    return typeof c === "string" ? c : c.session;
  }

  async function checkWorkspaceSession(original: HomeAuthSession, device: string): Promise<200 | 401 | 403 | 503> {
    if (mode !== "required" || !DEVICE.test(device) || !original.id || !original.user ||
        original.state !== "active" || !original.current || !original.thisDevice || original.suspicious !== false) return 403;
    const reply = await agent("POST", "/v1/auth/workspace-session/check", null, JSON.stringify({ id: original.id, user: original.user, device }));
    if (reply === "not-connected" || reply.status === "unreachable") return 503;
    if (reply.status === 401 || reply.status === 403) return reply.status;
    return reply.status === 200 && reply.body.active === true && (!original.mfa || reply.body.mfa === true) ? 200 : 503;
  }

  async function status(req: IncomingMessage): Promise<HomeAuthStatus> {
    const s = await agent("GET", "/v1/auth/status", null);
    const agentState: HomeAuthStatus["agent"] = s === "not-connected" ? "not-connected" : s.status === 200 ? "connected" : "unreachable";
    const configured = s !== "not-connected" && s.status === 200 && s.body.configured === true;
    const pk = s !== "not-connected" && s.status === 200 ? (s.body.passkeys as { available?: unknown; rp_id?: unknown; origins?: unknown } | undefined) : undefined;
    const passkeyRpId = pk?.available === true && typeof pk.rp_id === "string" ? str(pk.rp_id, 253) : null;
    const passkeyOrigins = pk?.available === true && Array.isArray(pk.origins) ? pk.origins.slice(0, 8).flatMap((o) => (typeof o === "string" ? [str(o, 300)] : [])) : [];
    // While sign-in is off there is no session to show: the /auth routes that would manage it are closed.
    const c = mode === "required" && agentState === "connected" ? await current(req) : "none";
    return {
      mode,
      agent: agentState,
      configured,
      session: typeof c === "string" ? null : c.session,
      failedLogins24h: typeof c === "string" ? null : c.failed,
      passkeyRpId,
      passkeyOrigins
    };
  }

  function relay(res: ServerResponse, reply: AgentReply | "not-connected", map?: (body: Record<string, unknown>) => unknown) {
    if (reply === "not-connected") return sendJson(res, 503, { error: "agent-not-connected" });
    if (reply.status === "unreachable") return sendJson(res, 503, { error: "agent-unreachable" });
    const error = typeof reply.body.error === "string" ? reply.body.error.slice(0, 64) : null;
    if (reply.status !== 200) {
      const extra = typeof reply.body.retry_after_ms === "number" ? { retryAfterMs: reply.body.retry_after_ms } : {};
      return sendJson(res, reply.status >= 500 ? 503 : reply.status, { error: error ?? "auth-failed", ...extra });
    }
    sendJson(res, 200, map ? map(reply.body) : { ok: true });
  }

  async function readInput(req: IncomingMessage, res: ServerResponse, max?: number): Promise<Record<string, unknown> | null> {
    const raw = await readBody(req, max);
    if (raw === null) {
      sendJson(res, 413, { error: "body-too-large" });
      return null;
    }
    try {
      const v: unknown = JSON.parse(raw);
      if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
    } catch {
      // fall through
    }
    sendJson(res, 400, { error: "invalid-json" });
    return null;
  }

  /** A successful agent login: keep its session token (and any device token) in cookies only. */
  function signedIn(req: IncomingMessage, res: ServerResponse, body: Record<string, unknown>, device: string): void {
    const token = body.token;
    const session = parseSession(body.session, device);
    if (typeof token !== "string" || !TOKEN.test(token) || !session) return sendJson(res, 503, { error: "agent-unreachable" });
    const maxAge = Math.max(0, Math.floor((Date.parse(session.expiresAt) - Date.now()) / 1000));
    const set = [cookie(req, SESSION_COOKIE, token, maxAge), cookie(req, DEVICE_COOKIE, device, DEVICE_MAX_AGE_S)];
    const issued = body.device_token;
    if (typeof issued === "string" && TRUSTED.test(issued)) set.push(cookie(req, TRUSTED_COOKIE, issued, TRUSTED_MAX_AGE_S));
    // Clear same-name cookies a HOME elsewhere on this host left at Path=/.
    for (const name of [SESSION_COOKIE, DEVICE_COOKIE]) set.push(`${name}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure(req)}`);
    res.setHeader("Set-Cookie", set);
    sendJson(res, 200, { session });
  }

  const publicKeyOf = (b: Record<string, unknown>) => ({ publicKey: b.publicKey && typeof b.publicKey === "object" ? b.publicKey : null });

  async function handle(req: IncomingMessage, res: ServerResponse, sub: string): Promise<void> {
    const method = req.method === "HEAD" ? "GET" : req.method;
    const route = `${method} ${sub}`;
    if (route === "GET /status") {
      const st = await status(req);
      // A token older than the agent's rotation age is replaced; the new one goes in the cookie only.
      const token = sessionToken(req);
      if (st.session && token) {
        const r = await agent("POST", "/v1/auth/rotate", token, "{}", true, deviceId(req));
        const next = r !== "not-connected" && r.status === 200 ? r.body.token : undefined;
        if (typeof next === "string" && TOKEN.test(next)) {
          const maxAge = Math.max(0, Math.floor((Date.parse(st.session.expiresAt) - Date.now()) / 1000));
          res.setHeader("Set-Cookie", cookie(req, SESSION_COOKIE, next, maxAge));
        }
      }
      return sendJson(res, 200, st);
    }
    // Sign-in is off: do not let anyone on loopback drive the agent's login (e.g. lock an account).
    if (mode !== "required") return sendJson(res, 404, { error: "auth-off" });
    if (method === "POST" && !sameOrigin(req)) return sendJson(res, 403, { error: "cross-origin-refused" });

    if (route === "POST /login") {
      const raw = await readBody(req);
      if (raw === null) return sendJson(res, 413, { error: "body-too-large" });
      let input: Record<string, unknown>;
      try {
        input = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        return sendJson(res, 400, { error: "invalid-json" });
      }
      if (typeof input?.user !== "string" || typeof input.password !== "string") return sendJson(res, 400, { error: "invalid-request" });
      const known = deviceId(req);
      const device = known ?? `home-${randomBytes(16).toString("base64url")}`;
      const code = typeof input.code === "string" && /^\d{6}$/.test(input.code) ? input.code : undefined;
      // The agent binds a device token to the device id it was issued with, so only send it with that id.
      const deviceToken = known ? trustedToken(req) ?? undefined : undefined;
      const rememberDevice = code !== undefined && input.remember === true ? true : undefined;
      const reply = await agent(
        "POST",
        "/v1/auth/login",
        null,
        JSON.stringify({ user: input.user, password: input.password, device, code, device_token: deviceToken, remember_device: rememberDevice })
      );
      if (reply !== "not-connected" && reply.status === 200) return signedIn(req, res, reply.body, device);
      // A device token the agent no longer accepts (removed, expired, new password) is dropped.
      if (deviceToken && reply !== "not-connected" && reply.status === 401 && reply.body.error === "mfa-required") {
        res.setHeader("Set-Cookie", cookie(req, TRUSTED_COOKIE, "", 0));
      }
      return relay(res, reply);
    }

    if (route === "POST /passkey/options") {
      return relay(res, await agent("POST", "/v1/auth/passkey/options", null, "{}"), publicKeyOf);
    }
    if (route === "POST /passkey/login") {
      const input = await readInput(req, res);
      if (!input) return;
      const [id, clientData, authenticatorData, signature] = [b64(input.id), b64(input.clientData), b64(input.authenticatorData), b64(input.signature)];
      if (!id || !clientData || !authenticatorData || !signature) return sendJson(res, 400, { error: "invalid-request" });
      const device = deviceId(req) ?? `home-${randomBytes(16).toString("base64url")}`;
      const body = { id, client_data: clientData, authenticator_data: authenticatorData, signature, user_handle: b64(input.userHandle), device };
      const reply = await agent("POST", "/v1/auth/passkey/login", null, JSON.stringify(body));
      if (reply !== "not-connected" && reply.status === 200) return signedIn(req, res, reply.body, device);
      return relay(res, reply);
    }

    const token = sessionToken(req);
    if (route === "POST /logout") {
      const reply = token ? await agent("POST", "/v1/auth/logout", token, "{}", false, deviceId(req)) : null;
      // Keep the cookie unless the agent ended the session (or it was already invalid), so the user can retry.
      if (reply && (reply === "not-connected" || reply.status === "unreachable" || (reply.status !== 200 && reply.status !== 401))) {
        return sendJson(res, 503, { error: "logout-failed" });
      }
      res.setHeader("Set-Cookie", cookie(req, SESSION_COOKIE, "", 0));
      return sendJson(res, 200, { ok: true });
    }
    if (!token) return sendJson(res, 401, { error: "login-required" });
    const device = deviceId(req);
    if (route === "GET /sessions") {
      return relay(res, await agent("GET", "/v1/auth/sessions", token, undefined, false, deviceId(req)), (b) => ({
        sessions: (Array.isArray(b.sessions) ? b.sessions : []).map((s) => parseSession(s, device)).filter(Boolean)
      }));
    }
    if (route === "GET /activity") {
      return relay(res, await agent("GET", "/v1/auth/activity", token, undefined, false, deviceId(req)), (b) => ({
        activity: (Array.isArray(b.activity) ? b.activity : []).flatMap((a): HomeLoginActivity[] => {
          if (!a || typeof a !== "object") return [];
          const r = a as Record<string, unknown>;
          return [{ at: iso(r.at), method: str(r.method, 32), success: r.success === true, event: str(r.event, 64) }];
        })
      }));
    }
    if (route === "GET /devices") {
      const mine = trustedToken(req) ? device : null;
      return relay(res, await agent("GET", "/v1/auth/devices", token, undefined, false, deviceId(req)), (b) => ({
        devices: (Array.isArray(b.devices) ? b.devices : []).flatMap((d): HomeTrustedDevice[] => {
          if (!d || typeof d !== "object") return [];
          const r = d as Record<string, unknown>;
          if (typeof r.id !== "string") return [];
          return [{ id: str(r.id), thisBrowser: mine !== null && r.device_id === mine, addedAt: iso(r.created_at), expiresAt: iso(r.expires_at) }];
        })
      }));
    }
    if (route === "POST /devices/remove") {
      const raw = await readBody(req);
      if (raw === null) return sendJson(res, 413, { error: "body-too-large" });
      let input: Record<string, unknown>;
      try {
        input = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        return sendJson(res, 400, { error: "invalid-json" });
      }
      const body = typeof input?.id === "string" ? { id: input.id } : input?.all === true ? { all: true } : null;
      if (!body) return sendJson(res, 400, { error: "invalid-request" });
      return relay(res, await agent("POST", "/v1/auth/devices/remove", token, JSON.stringify(body), false, deviceId(req)), (b) => ({ removed: Number(b.removed) || 0 }));
    }
    if (route === "GET /passkeys") {
      return relay(res, await agent("GET", "/v1/auth/passkeys", token, undefined, false, device), (b) => ({
        passkeys: (Array.isArray(b.passkeys) ? b.passkeys : []).flatMap((p): HomePasskey[] => {
          if (!p || typeof p !== "object") return [];
          const r = p as Record<string, unknown>;
          if (typeof r.id !== "string") return [];
          return [{ id: str(r.id, 1400), name: str(r.name, 64), createdAt: iso(r.created_at), lastUsedAt: iso(r.last_used_at), synced: r.synced === true }];
        })
      }));
    }
    if (route === "POST /passkeys/register/options") {
      return relay(res, await agent("POST", "/v1/auth/passkeys/register/options", token, "{}", false, device), publicKeyOf);
    }
    if (route === "POST /passkeys/register") {
      const input = await readInput(req, res);
      if (!input) return;
      const [id, clientData, attestation] = [b64(input.id), b64(input.clientData), b64(input.attestation)];
      const name = typeof input.name === "string" ? input.name.slice(0, 64) : undefined;
      if (!id || !clientData || !attestation) return sendJson(res, 400, { error: "invalid-request" });
      const body = JSON.stringify({ id, client_data: clientData, attestation, name });
      return relay(res, await agent("POST", "/v1/auth/passkeys/register", token, body, false, device), () => ({ ok: true }));
    }
    if (route === "POST /passkeys/remove") {
      const input = await readInput(req, res);
      if (!input) return;
      const id = b64(input.id);
      if (!id) return sendJson(res, 400, { error: "invalid-request" });
      return relay(res, await agent("POST", "/v1/auth/passkeys/remove", token, JSON.stringify({ id }), false, device), (b) => ({
        removed: Number(b.removed) || 0,
        revoked: Number(b.revoked) || 0
      }));
    }
    if (route === "GET /mfa") {
      return relay(res, await agent("GET", "/v1/auth/mfa", token, undefined, false, device), (b) => ({ enabled: b.enabled === true, pending: b.pending === true }));
    }
    if (route === "POST /mfa/enroll" || route === "POST /mfa/confirm" || route === "POST /mfa/disable") {
      const input = await readInput(req, res);
      if (!input) return;
      const password = typeof input.password === "string" && input.password.length <= 1024 ? input.password : undefined;
      const code = typeof input.code === "string" && /^\d{6}$/.test(input.code) ? input.code : undefined;
      const step = route.slice("POST /mfa/".length);
      if ((step !== "confirm" && !password) || (step !== "enroll" && !code)) return sendJson(res, 400, { error: "invalid-request" });
      const body = JSON.stringify(step === "enroll" ? { password } : step === "confirm" ? { code } : { password, code });
      const reply = await agent("POST", `/v1/auth/mfa/${step}`, token, body, false, device);
      // Confirming replaces the session token: keep the new one in the cookie only.
      if (step === "confirm" && reply !== "not-connected" && reply.status === 200) {
        const next = reply.body.token;
        const session = parseSession(reply.body.session, device);
        if (typeof next !== "string" || !TOKEN.test(next) || !session) return sendJson(res, 503, { error: "agent-unreachable" });
        const maxAge = Math.max(0, Math.floor((Date.parse(session.expiresAt) - Date.now()) / 1000));
        res.setHeader("Set-Cookie", cookie(req, SESSION_COOKIE, next, maxAge));
        return sendJson(res, 200, { enabled: true, revoked: Number(reply.body.revoked) || 0, session });
      }
      return relay(res, reply, (b) =>
        step === "enroll"
          ? { otpauthUri: str(b.otpauth_uri, 512), secret: str(b.secret, 128) }
          : { enabled: b.enabled === true, revoked: Number(b.revoked) || 0 }
      );
    }
    if (route === "GET /vault") {
      const [st, list, leases] = await Promise.all([
        agent("GET", "/v1/vault/status", token, undefined, false, device),
        agent("GET", "/v1/vault/secrets", token, undefined, false, device),
        agent("GET", "/v1/vault/leases", token, undefined, false, device)
      ]);
      if (st === "not-connected" || st.status !== 200) return relay(res, st);
      const items = (r: typeof list, key: string) => (r !== "not-connected" && r.status === 200 && Array.isArray(r.body[key]) ? (r.body[key] as unknown[]) : []);
      return sendJson(res, 200, {
        status: parseVaultStatus(st.body),
        secrets: items(list, "secrets").slice(0, 500).map(parseVaultSecret).filter((x): x is HomeVaultSecret => x !== null),
        leases: items(leases, "leases").slice(0, 500).map(parseVaultLease).filter((x): x is HomeVaultLease => x !== null)
      });
    }
    if (route === "POST /vault/unlock") {
      const input = await readInput(req, res);
      if (!input) return;
      const passphrase = secretText(input.passphrase, 1024);
      if (!passphrase) return sendJson(res, 400, { error: "invalid-request" });
      return relay(res, await agent("POST", "/v1/vault/unlock", token, JSON.stringify({ passphrase }), false, device), parseVaultStatus);
    }
    if (route === "POST /vault/lock") {
      return relay(res, await agent("POST", "/v1/vault/lock", token, "{}", false, device), () => ({ ok: true }));
    }
    if (route === "POST /vault/secrets") {
      const input = await readInput(req, res, MAX_VAULT_BODY);
      if (!input) return;
      const name = typeof input.name === "string" ? input.name.trim() : "";
      const value = secretText(input.value, MAX_VAULT_VALUE);
      const category = typeof input.category === "string" && CATEGORIES.has(input.category) ? input.category : undefined;
      const expires = input.expiresAt === undefined || input.expiresAt === null ? null : typeof input.expiresAt === "number" && Number.isInteger(input.expiresAt) && input.expiresAt > 0 && input.expiresAt <= MAX_DATE_MS ? input.expiresAt : undefined;
      if (!name || [...name].length > 100 || /\p{Cc}/u.test(name) || !value || !category || expires === undefined) return sendJson(res, 400, { error: "invalid-request" });
      const body = JSON.stringify({ name, category, value, expires_at: expires });
      return relay(res, await agent("POST", "/v1/vault/secrets", token, body, false, device), (b) => ({ id: str(b.id, 80) }));
    }
    if (route === "POST /vault/secrets/reveal" || route === "POST /vault/rotate") {
      const input = await readInput(req, res);
      if (!input) return;
      const password = secretText(input.password, 1024);
      const code = input.code === undefined || input.code === "" ? undefined : typeof input.code === "string" && CODE.test(input.code) ? input.code : null;
      const reveal = route === "POST /vault/secrets/reveal";
      const id = typeof input.id === "string" && VAULT_ID.test(input.id) ? input.id : undefined;
      const passphrase = secretText(input.passphrase, 1024);
      if (!password || code === null || (reveal ? !id : !passphrase)) return sendJson(res, 400, { error: "invalid-request" });
      const body = JSON.stringify(reveal ? { id, password, code } : { password, code, passphrase });
      if (reveal) {
        return relay(res, await agent("POST", "/v1/vault/secrets/reveal", token, body, false, device), (b) => ({ value: typeof b.value === "string" ? b.value : "" }));
      }
      return relay(res, await agent("POST", "/v1/vault/rotate", token, body, false, device), parseVaultStatus);
    }
    if (route === "POST /vault/secrets/revoke" || route === "POST /vault/leases/revoke") {
      const input = await readInput(req, res);
      if (!input) return;
      if (typeof input.id !== "string" || !VAULT_ID.test(input.id)) return sendJson(res, 400, { error: "invalid-request" });
      const path = route === "POST /vault/secrets/revoke" ? "/v1/vault/secrets/revoke" : "/v1/vault/leases/revoke";
      return relay(res, await agent("POST", path, token, JSON.stringify({ id: input.id }), false, device), (b) => ({ leasesRevoked: whole(b.leases_revoked) }));
    }
    if (route === "POST /vault/leases") {
      const input = await readInput(req, res);
      if (!input) return;
      const purpose = typeof input.purpose === "string" ? input.purpose.trim() : "";
      // The Agent keeps only the origin of a destination, so a path here would silently widen the lease.
      const destinations = textList(input.destinations, 1, 8, (u) => u.length <= 256 && /^https?:\/\/[^\s/?#@]+\/?$/.test(u));
      const operations = textList(input.operations, 1, 8, (o) => OPERATION.test(o));
      const paths = input.paths === undefined || (Array.isArray(input.paths) && input.paths.length === 0) ? null : textList(input.paths, 1, 16, (q) => q.length <= 256 && q.startsWith("/") && !q.startsWith("//") && !/[?#\s\\]/.test(q));
      const ttl = intIn(input.ttlMinutes, 1, 1440);
      const maxUses = intIn(input.maxUses, 1, 1000);
      const inject = typeof input.inject === "string" && INJECTS.has(input.inject) ? input.inject : undefined;
      if (typeof input.secretId !== "string" || !VAULT_ID.test(input.secretId) || typeof input.holder !== "string" || !HOLDER.test(input.holder) || !purpose || purpose.length > 200 || /\p{Cc}/u.test(purpose) || !destinations || !operations || paths === undefined || !ttl || !maxUses || !inject) {
        return sendJson(res, 400, { error: "invalid-request" });
      }
      const body = JSON.stringify({ secret_id: input.secretId, holder: input.holder, purpose, destinations, operations, paths, ttl_minutes: ttl, max_uses: maxUses, inject, delivery: "proxy" });
      return relay(res, await agent("POST", "/v1/vault/leases", token, body, false, device), (b) => ({ lease: parseVaultLease(b.lease) }));
    }
    if (route === "POST /vault/leases/budget") {
      const input = await readInput(req, res);
      if (!input) return;
      const maxUses = intIn(input.maxUses, 1, 1000);
      if (typeof input.id !== "string" || !VAULT_ID.test(input.id) || !maxUses) return sendJson(res, 400, { error: "invalid-request" });
      return relay(res, await agent("POST", "/v1/vault/leases/budget", token, JSON.stringify({ id: input.id, max_uses: maxUses }), false, device), (b) => ({ lease: parseVaultLease(b.lease) }));
    }
    if (route === "GET /detection") {
      return relay(res, await agent("GET", "/v1/detection", token, undefined, false, device), parseDetection);
    }
    if (route === "POST /detection/mark") {
      const input = await readInput(req, res);
      if (!input) return;
      const state = disposition(input.state);
      const reason = typeof input.reason === "string" ? input.reason.trim() : "";
      const days = state ? intIn(input.days, 1, DETECTION_MAX_DAYS[state]) : undefined;
      if (typeof input.key !== "string" || !DETECTION_KEY.test(input.key) || !state || !days || !reason || [...reason].length > DETECTION_MAX_REASON || /\p{Cc}/u.test(reason)) {
        return sendJson(res, 400, { error: "invalid-request" });
      }
      const body = JSON.stringify({ key: input.key, state, reason, days });
      return relay(res, await agent("POST", "/v1/detection/mark", token, body, false, device));
    }
    if (route === "POST /detection/reopen") {
      const input = await readInput(req, res);
      if (!input) return;
      if (typeof input.key !== "string" || !DETECTION_KEY.test(input.key)) return sendJson(res, 400, { error: "invalid-request" });
      return relay(res, await agent("POST", "/v1/detection/reopen", token, JSON.stringify({ key: input.key }), false, device));
    }
    if (route === "GET /permissions") {
      return relay(res, await agent("GET", "/v1/permissions", token, undefined, false, device), (b): HomePermissions => ({
        grants: (Array.isArray(b.grants) ? b.grants : []).map(parseGrant).filter((g): g is HomePermissionGrant => g !== null),
        findings: (Array.isArray(b.findings) ? b.findings : []).map((f): HomePermissionFinding => {
          const r = rec(f);
          return { kind: str(r.kind, 48), severity: str(r.severity, 16), grantId: str(r.grant_id, 80), subject: principal(r.subject) };
        }),
        history: (Array.isArray(b.history) ? b.history : []).slice(0, 200).map((h): HomePermissionChange => {
          const r = rec(h);
          return { at: iso(r.at), actor: principal(r.actor), kind: str(r.kind, 32), grantId: str(r.grant_id, 80), subject: r.subject ? principal(r.subject) : "" };
        })
      }));
    }
    if (route === "POST /permissions/grant") {
      const input = await readInput(req, res);
      if (!input) return;
      const subject = principalInput(input.subject);
      const resource = principalInput(input.resource);
      const actions = Array.isArray(input.actions) && input.actions.length > 0 && input.actions.length <= 11 && input.actions.every((a) => typeof a === "string" && /^[a-z]{1,16}$/.test(a)) ? input.actions : undefined;
      const ttl = input.ttlMs === undefined || input.ttlMs === null ? undefined : typeof input.ttlMs === "number" && Number.isInteger(input.ttlMs) && input.ttlMs > 0 ? input.ttlMs : null;
      if (!subject || !resource || !actions || ttl === null) return sendJson(res, 400, { error: "invalid-request" });
      const body = JSON.stringify({ subject, actions, resource, effect: input.effect === "deny" ? "deny" : "allow", ...(ttl ? { ttl_ms: ttl } : {}) });
      return relay(res, await agent("POST", "/v1/permissions/grant", token, body, false, device), (b) => ({ grant: parseGrant(b.grant) }));
    }
    if (route === "POST /permissions/revoke") {
      const input = await readInput(req, res);
      if (!input) return;
      const subject = principalInput(input.subject);
      const body = typeof input.id === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(input.id) ? { id: input.id } : subject ? { subject } : null;
      if (!body) return sendJson(res, 400, { error: "invalid-request" });
      return relay(res, await agent("POST", "/v1/permissions/revoke", token, JSON.stringify(body), false, device), (b) => ({
        revoked: Array.isArray(b.revoked) ? b.revoked.length : 0
      }));
    }
    if (route === "POST /permissions/check") {
      const input = await readInput(req, res);
      if (!input) return;
      const subject = principalInput(input.subject);
      const resource = principalInput(input.resource);
      const action = typeof input.action === "string" && /^[a-z]{1,16}$/.test(input.action) ? input.action : undefined;
      if (!subject || !resource || !action) return sendJson(res, 400, { error: "invalid-request" });
      return relay(res, await agent("POST", "/v1/permissions/check", token, JSON.stringify({ subject, action, resource, mfa: input.mfa === true }), false, device), (b) => {
        const d = rec(b.decision);
        return { allowed: d.allowed === true, reason: str(d.reason, 48) };
      });
    }
    if (route === "POST /revoke") {
      const raw = await readBody(req);
      if (raw === null) return sendJson(res, 413, { error: "body-too-large" });
      let input: Record<string, unknown>;
      try {
        input = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        return sendJson(res, 400, { error: "invalid-json" });
      }
      const body =
        typeof input?.id === "string" ? { id: input.id } : input?.others === true
            ? { all: true, keep_current: true }
            : input?.suspicious === true
              ? { suspicious: true }
              : null;
      if (!body) return sendJson(res, 400, { error: "invalid-request" });
      return relay(res, await agent("POST", "/v1/auth/revoke", token, JSON.stringify(body), false, deviceId(req)), (b) => ({ revoked: Number(b.revoked) || 0 }));
    }
    sendJson(res, 404, { error: "not-found" });
  }

  async function mintFastTicket(req: IncomingMessage, threadId: string, send?: { requestId: string; text: string }, turnId?: string, approvalId?: string, accepting = false): Promise<{ ticket: string } | { status: number }> {
    const token = sessionToken(req), device = deviceId(req);
    if (mode !== "required" || !token || !device) return { status: 401 };
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(threadId)) return { status: 400 };
    if (send && (!/^[A-Za-z0-9_-]{1,128}$/.test(send.requestId) || !send.text.trim() || send.text.includes("\0") || Buffer.byteLength(send.text, "utf8") > 16384)) return { status: 400 };
    if (turnId !== undefined && !/^[A-Za-z0-9_-]{1,128}$/.test(turnId)) return { status: 400 };
    if (approvalId !== undefined && (turnId === undefined || !/^[0-9a-f]{64}$/.test(approvalId))) return { status: 400 };
    const input = approvalId !== undefined ? { version: 1, backend: "codex", action: accepting ? "accept-approval" : "decline-approval", threadId, turnId, approvalId } : turnId !== undefined ? { version: 1, backend: "codex", action: "interrupt-turn", threadId, turnId } : send ? { version: 1, backend: "codex", action: "send-message", threadId, requestId: send.requestId, textDigest: createHash("sha256").update(send.text, "utf8").digest("hex") }
      : { version: 1, backend: "codex", action: "read-thread", threadId };
    const reply = await agent("POST", "/v1/auth/chat-delegation/mint", token, JSON.stringify(input), false, device);
    if (reply === "not-connected" || reply.status === "unreachable") return { status: 503 };
    if (reply.status !== 200) return { status: [401, 403, 429].includes(reply.status) ? reply.status : 503 };
    const ticket = reply.body.ticket;
    return typeof ticket === "string" && /^dsachat_[0-9a-f]{64}$/.test(ticket) ? { ticket } : { status: 503 };
  }

  return { mode, check, checkWorkspaceSession, handle,
    mintFastRead: (req, threadId) => mintFastTicket(req, threadId),
    mintFastSend: (req, threadId, requestId, text) => mintFastTicket(req, threadId, { requestId, text }),
    mintFastInterrupt: (req, threadId, turnId) => mintFastTicket(req, threadId, undefined, turnId),
    mintFastDecline: (req, threadId, turnId, approvalId) => mintFastTicket(req, threadId, undefined, turnId, approvalId),
    mintFastAccept: (req, threadId, turnId, approvalId) => mintFastTicket(req, threadId, undefined, turnId, approvalId, true)
  };
}
