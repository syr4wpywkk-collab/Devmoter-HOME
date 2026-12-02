import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import type { HomeAuth } from "../server/home-auth.ts";
import { FAST_UI_API, fastUiRoute, createFastUiGateway } from "../server/fast-ui-gateway.ts";

const origin = "https://pc.example.ts.net";
test("FAST bridge rejects non-exact paths, local recovery, generic RPC and mutations", () => {
  assert.equal(fastUiRoute("GET", FAST_UI_API + "/projects"), "/api/projects");
  assert.equal(fastUiRoute("POST", FAST_UI_API + "/auth/passkey/login/verify"), "/api/auth/passkey/login/verify");
  for (const p of ["auth/local/login", "auth/passkey/register/options", "office/documents", "auth/github/start", "terminal/sessions"]) {
    assert.equal(fastUiRoute("POST", FAST_UI_API + "/" + p), null);
  }
  for (const p of ["projects?x=1", "x/../projects", "%70rojects", "projects/", "opencode/session"]) assert.equal(fastUiRoute("GET", FAST_UI_API + "/" + p), null);
});

test("experimental bridge checks both session scope and public origin, projects only FAST cookies", async () => {
  const token = "a".repeat(43);
  const seen: Headers[] = [];
  const auth: Pick<HomeAuth, "mode" | "check"> = {
    mode: "required",
    check: async req => {
      if (!req.headers.cookie?.includes("devmoter_home_session=")) return "none";
      return { id: req.headers.cookie.includes("home_session=other") ? "other" : "current", user: "owner", method: "password", mfa: false, thisDevice: true, issuedAt: "", expiresAt: "", lastSeen: "", state: "active", current: true, suspicious: false };
    }
  };
  const env = { DEVMOTER_HOME_FAST_URL: "http://127.0.0.1:8787", DEVMOTER_HOME_FAST_UI_ORIGIN: origin };
  const fetcher: typeof fetch = async (url, init) => {
    const headers = new Headers(init?.headers);
    seen.push(headers);
    if (String(url).endsWith("/auth/agent/login")) return Response.json({ ok: true }, { headers: { "set-cookie": "devmoter_session=" + token + "; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=3600" } });
    return Response.json({ ok: headers.get("cookie") === "devmoter_session=" + token }, { status: headers.get("cookie") === "devmoter_session=" + token ? 200 : 401 });
  };
  const gateway = createFastUiGateway(env, auth, fetcher);
  const server = createServer((req, res) => { void gateway(req, res); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const call = (method: string, path: string, headers: Record<string, string> = {}, body?: string) =>
    new Promise<{ status: number; cookies: string[] }>((resolve, reject) => {
      const req = request({ hostname: "127.0.0.1", port, path: FAST_UI_API + path, method, headers: { host: "pc.example.ts.net", ...headers } }, res => {
        res.resume(); res.on("end", () => resolve({ status: res.statusCode ?? 0, cookies: res.headers["set-cookie"] ?? [] }));
      });
      req.on("error", reject); req.end(body);
    });
  const home = "devmoter_home_session=home; devmoter_home_device=device";
  try {
    assert.equal((await call("GET", "/projects")).status, 404);
    Object.assign(env, { DEVMOTER_HOME_FAST_UI_EXPERIMENTAL: "1" });
    Object.assign(env, { DEVMOTER_HOME_FAST_FULL_URL: "https://fast.example.net" });
    assert.equal((await call("GET", "/projects", { cookie: home })).status, 404);
    assert.equal(seen.length, 0);
    Object.assign(env, { DEVMOTER_HOME_FAST_FULL_URL: "" });
    assert.equal((await call("GET", "/projects")).status, 401);
    assert.equal((await call("POST", "/auth/agent/login", { cookie: home, origin: "https://evil.example" })).status, 403);
    assert.equal(seen.length, 0);
    const login = await call("POST", "/auth/agent/login", { cookie: home + "; devmoter_session=foreign", origin, "content-type": "application/json", authorization: "Bearer ignored" }, "{}");
    assert.equal(login.status, 200);
    assert.equal(login.cookies.length, 1);
    const cookie = login.cookies[0], first = seen[0];
    assert.ok(cookie);
    assert.ok(first);
    assert.match(cookie, /Path=\/api\/home\/v1\/workspaces\/fast-ui\/; Secure; HttpOnly; SameSite=Strict/);
    assert.equal(first.get("host"), "pc.example.ts.net");
    assert.equal(first.get("authorization"), null);
    assert.equal(first.get("cookie"), null);
    const scoped = cookie.split(";")[0];
    assert.equal((await call("GET", "/projects", { cookie: home + "; " + scoped })).status, 200);
    assert.equal((await call("GET", "/projects", { cookie: home.replace("session=home", "session=other") + "; " + scoped })).status, 401);
    assert.equal((await call("GET", "/projects", { cookie: home + "; devmoter_session=" + token })).status, 401);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
