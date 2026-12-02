import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { HOME_API_PREFIX, type HomeAuthSession } from "@devmoter/contracts";
import { DEVICE_COOKIE, parseCookies, type HomeAuth } from "./home-auth.ts";
import { homePublicOrigin, matchesHomeBrowserOrigin, isJsonRequest } from "./public-origin.ts";
import { isAllowedHostHeader, parseLoopbackUrl } from "./loopback.ts";
import { readCapped } from "./module-status.ts";
import { sendJson } from "./http.ts";

export const FAST_SSO_PREFIX = HOME_API_PREFIX + "/workspaces/fast-sso";
const HEX = /^[a-f0-9]{64}$/;
const CODE = /^dmfsc_[a-f0-9]{64}$/;
const GRANT = /^dmfsg_[a-f0-9]{64}$/;
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const random = () => randomBytes(32).toString("hex");
const MAX = 128;
const CODE_TTL = 60_000;
const MAX_GRANT_TTL = 12 * 60 * 60 * 1000;

function origin(raw: string | undefined): string | null {
  if (!raw || !/^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?\/?$/i.test(raw)) return null;
  try {
    const u = new URL(raw);
    return /^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/i.test(u.hostname) && u.port !== "0" ? u.origin : null;
  } catch { return null; }
}
async function body(req: IncomingMessage): Promise<string | null> {
  if (Number(req.headers["content-length"] ?? 0) > 2048) return null;
  let total = 0;
  const chunks: Buffer[] = [];
  try {
    for await (const c of req) {
      const b = Buffer.from(c);
      total += b.length;
      if (total > 2048) return null;
      chunks.push(b);
    }
    return Buffer.concat(chunks).toString("utf8");
  } catch { return null; }
}
function fields(params: URLSearchParams, keys: string[]): Record<string, string> | null {
  if ([...params.keys()].length !== keys.length || keys.some(k => params.getAll(k).length !== 1)) return null;
  return Object.fromEntries(keys.map(k => [k, params.get(k)!]));
}
function form(res: ServerResponse, action: string, values: Record<string, string>, auto = false) {
  // All values have already passed fixed hex/token validation. Action is a pinned origin/path.
  const nonce = random();
  res.statusCode = 200;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "origin");
  res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action " + (action.startsWith("/") ? "'self'" : new URL(action).origin) + "; script-src 'nonce-" + nonce + "'");
  const inputs = Object.entries(values).map(([k,v]) => '<input type="hidden" name="' + k + '" value="' + v + '">').join("");
  res.end('<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>DevMoter FAST 認証</title><h1>FAST 完全版への認証</h1><p>HOMEの認証済み所有者として、FASTに接続します。</p><form id="transfer" method="post" action="' + action + '">' + inputs + '<button type="submit">続ける</button></form>' + (auto ? '<script nonce="' + nonce + '">document.getElementById("transfer").submit()</script>' : '') + '</html>');
}

type Parent = { session: HomeAuthSession; device: string; expires: number };
type Pending = Parent & { state: string; challenge: string };
export function createFastSsoBroker(env: NodeJS.ProcessEnv, auth: Pick<HomeAuth, "mode" | "check" | "checkWorkspaceSession">, fetcher: typeof fetch = fetch, now = Date.now) {
  const home = origin(env.DEVMOTER_HOME_FAST_SSO_ORIGIN), fast = origin(env.DEVMOTER_HOME_FAST_FULL_URL);
  const owner = env.DEVMOTER_SECURITY_AGENT_SIGN_IN_USER?.trim();
  const enabled = !!home && !!fast && new URL(home).hostname !== new URL(fast).hostname &&
    !!owner && /^[a-zA-Z0-9._-]{1,64}$/.test(owner) && auth.mode === "required" && !!auth.checkWorkspaceSession &&
    env.DEVMOTER_HOME_FAST_UI_EXPERIMENTAL !== "1";
  const pending = new Map<string, Pending>();
  const grants = new Map<string, Parent>();
  const clean = () => {
    for (const [k,v] of pending) if (v.expires <= now()) pending.delete(k);
    for (const [k,v] of grants) if (v.expires <= now()) grants.delete(k);
  };
  const deny = (res: ServerResponse, status = 403) => sendJson(res, status, { error: "fast-sso-denied" });
  const valid = async (p: Parent) => {
    if (p.expires <= now() || !auth.checkWorkspaceSession) return false;
    return (await auth.checkWorkspaceSession(p.session, p.device)) === 200;
  };
  async function service(req: IncomingMessage) {
    if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "") ||
        !isAllowedHostHeader(req.headers.host) ||
        Object.keys(req.headers).some(k => ["origin","cookie","sec-fetch-site","referer","forwarded"].includes(k) || k.startsWith("x-forwarded-"))) return false;
    const bearer = req.headers.authorization;
    if (typeof bearer !== "string" || !/^Bearer dsasvc_[a-f0-9]{64}$/.test(bearer)) return false;
    const base = parseLoopbackUrl(env.DEVMOTER_HOME_SECURITY_URL);
    if (!base || base.protocol !== "http:") return false;
    const url = new URL("/v1/check", base);
    url.searchParams.set("principal", "agent:fast-codex");
    url.searchParams.set("op", "read");
    try {
      const r = await fetcher(url, { headers: { authorization: bearer }, redirect: "error", signal: AbortSignal.timeout(3000) });
      if (r.status !== 200) { await r.body?.cancel(); return false; }
      const raw = await readCapped(r, 4096);
      return raw !== null && JSON.parse(raw)?.allowed === true;
    } catch { return false; }
  }
  return async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    if (!enabled || !home || !fast) return deny(res, 404);
    clean();
    const route = url.pathname.slice(FAST_SSO_PREFIX.length);
    try {
      if (route === "/authorize" && req.method === "GET") {
        if (homePublicOrigin(req) !== home) return deny(res);
        const input = fields(url.searchParams, ["state", "challenge"]);
        if (!input || !HEX.test(input.state!) || !HEX.test(input.challenge!)) return deny(res, 400);
        return form(res, FAST_SSO_PREFIX + "/mint", input);
      }
      if (route === "/mint" && req.method === "POST") {
        if (url.search || homePublicOrigin(req) !== home || !matchesHomeBrowserOrigin(req) ||
            req.headers["content-type"]?.split(";")[0] !== "application/x-www-form-urlencoded") return deny(res);
        const raw = await body(req);
        const input = raw === null ? null : fields(new URLSearchParams(raw), ["state", "challenge"]);
        if (!input || !HEX.test(input.state!) || !HEX.test(input.challenge!)) return deny(res, 400);
        const s = await auth.check(req);
        const device = parseCookies(req.headers.cookie).get(DEVICE_COOKIE);
        if (typeof s === "string" || !device || s.user !== owner || !s.mfa || !s.thisDevice || !s.current || s.state !== "active" || s.suspicious !== false) return deny(res, 401);
        const p: Pending = { session: s, device, expires: Math.min(now() + CODE_TTL, Date.parse(s.expiresAt)), state: input.state!, challenge: input.challenge! };
        if (!Number.isFinite(p.expires) || !await valid(p)) return deny(res);
        clean();
        if (pending.size >= MAX) return deny(res, 429);
        const code = "dmfsc_" + random();
        pending.set(hash(code), p);
        return form(res, fast + "/api/auth/home-sso/callback", { state: p.state, code }, true);
      }
      if (!["/redeem","/verify","/end"].includes(route) || req.method !== "POST" || url.search || !isJsonRequest(req) || !await service(req)) return deny(res);
      const raw = await body(req);
      const value = raw === null ? null : JSON.parse(raw);
      if (!value || typeof value !== "object" || Array.isArray(value)) return deny(res, 400);
      if (route === "/redeem") {
        if (Object.keys(value).length !== 3 || !CODE.test(value.code) || !HEX.test(value.state) || !HEX.test(value.proof)) return deny(res, 400);
        const k = hash(value.code), p = pending.get(k);
        // Only a correctly bound browser can consume the code. Consume synchronously before awaits.
        if (!p || p.state !== value.state || p.challenge !== hash(value.proof)) return deny(res);
        pending.delete(k);
        if (!await valid(p)) return deny(res);
        clean();
        if (grants.size >= MAX) return deny(res, 429);
        const expires = Math.min(Date.parse(p.session.expiresAt), now() + MAX_GRANT_TTL);
        if (!Number.isFinite(expires) || expires <= now()) return deny(res);
        const grant = "dmfsg_" + random();
        grants.set(hash(grant), { session: p.session, device: p.device, expires });
        return sendJson(res, 200, { grant, owner, mfa: true });
      }
      if (Object.keys(value).length !== 1 || !GRANT.test(value.grant)) return deny(res, 400);
      const k = hash(value.grant), p = grants.get(k);
      if (route === "/end") { grants.delete(k); return sendJson(res, 200, { ok: true }); }
      if (!p || !await valid(p) || grants.get(k) !== p) { grants.delete(k); return deny(res, 401); }
      return sendJson(res, 200, { active: true, owner });
    } catch { return deny(res, 503); }
  };
}
