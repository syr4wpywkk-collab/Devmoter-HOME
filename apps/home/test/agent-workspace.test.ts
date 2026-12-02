import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fastLoopbackFetch } from "../server/fast-ui-gateway.ts";
import { AGENT_WORKSPACE_PREFIX, agentWorkspaceRoute, createAgentWorkspaceGateway } from "../server/agent-workspace.ts";
import { type HomeAuth } from "../server/home-auth.ts";

const origin = "https://pc.example.ts.net";
const prefix = AGENT_WORKSPACE_PREFIX;
const url = (suffix: string) => new URL(prefix + suffix, origin);
test("Agent mount maps only explicit UI operations, with validated IDs and query", () => {
  assert.deepEqual(agentWorkspaceRoute("GET", url("/sessions?q=hello")), { path: "/api/sessions?q=hello", stream: false });
  assert.deepEqual(agentWorkspaceRoute("GET", url("/runs/r1/events?after=42")), { path: "/api/runs/r1/events?after=42", stream: true });
  assert.equal(agentWorkspaceRoute("POST", url("/runs/r1/approval"))?.path, "/api/runs/r1/approval");
  for (const path of ["/exec", "/sessions/a%2Fb/messages", "/sessions?q=a&q=b", "/runs/a/events?url=http://127.0.0.1", "/auth/token"]) {
    assert.equal(agentWorkspaceRoute("GET", url(path)), null, path);
  }
  assert.equal(agentWorkspaceRoute("POST", url("/status")), null);
});

test("Gateway requires HOME auth and exact public origin, isolates Agent cookie and never forwards other credentials", async () => {
  let calls = 0;
  let last: { url: string; headers: Headers } | undefined;
  const agentSid = "a".repeat(43);
  const fetcher: typeof fetch = async (target, init) => {
    calls++;
    const headers = new Headers(init?.headers);
    last = { url: String(target), headers };
    if (String(target).endsWith("/api/auth/login")) {
      return Response.json({ authenticated: true }, { headers: { "set-cookie": "dm_agent_session=" + agentSid + "; HttpOnly; SameSite=Strict; Path=/" } });
    }
    if (headers.get("cookie") !== "dm_agent_session=" + agentSid) return Response.json({ error: { code: "unauthorized" } }, { status: 401 });
    if (String(target).includes("/events")) return new Response('id: 1\ndata: {"type":"run.completed"}\n\n', { headers: { "content-type": "text/event-stream" } });
    return Response.json({ data: [] });
  };
  const auth: Pick<HomeAuth, "mode" | "check"> = {
    mode: "required",
    check: async (req: IncomingMessage) => {
      const cookie = req.headers.cookie ?? "";
      if (!cookie.includes("devmoter_home_session=")) return "none";
      const kind = /(?:^|; )test_session=([^;]+)/.exec(cookie)?.[1];
      if (kind === "unavailable") return "unavailable";
      return {
        id: cookie.includes("devmoter_home_session=home2") ? "other-session" : "session", user: "owner", method: "password", mfa: false,
        thisDevice: kind !== "wrong-device", issuedAt: "", expiresAt: "", lastSeen: "",
        state: kind === "revoked" ? "revoked" : kind === "expired" ? "expired" : "active",
        current: kind !== "not-current", suspicious: kind === "suspicious"
      };
    },
  };
  const gateway = createAgentWorkspaceGateway({ DEVMOTER_HOME_AGENT_URL: "http://127.0.0.1:8650" }, auth, fetcher);
  const server = createServer((req, res) => { void gateway(req, res, new URL(req.url ?? "/", origin)); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const endpoint = "http://127.0.0.1:" + port;
  const home = "devmoter_home_session=home1; devmoter_home_device=device1";
  // Send the actual public Host using the HTTP transport; Node fetch normalizes it to loopback.
  const call = (suffix: string, init: RequestInit = {}) => fastLoopbackFetch(endpoint + prefix + suffix, {
    ...init, headers: { host: "pc.example.ts.net", ...(init.headers as Record<string, string>) },
  });
  try {
    assert.equal((await call("/sessions")).status, 401);
    assert.equal(calls, 0);
    const wrongOrigin = await call("/auth/login", { method: "POST", body: "{}", headers: { cookie: home, origin: "https://other.example", "content-type": "application/json" } });
    assert.equal(wrongOrigin.status, 403);
    assert.equal(calls, 0);
    for (const headers of [
      { origin: "http://pc.example.ts.net" },
      { origin: "https://pc.example.ts.net:8443" },
      { origin, "sec-fetch-site": "same-site" },
      { origin, "sec-fetch-site": "cross-site" }
    ] as Record<string, string>[]) {
      const denied = await call("/auth/login", { method: "POST", body: "{}", headers: { cookie: home, "content-type": "application/json", ...headers } });
      assert.equal(denied.status, 403);
      await denied.text();
    }
    const missingOrigin = await call("/auth/login", { method: "POST", body: "{}", headers: { cookie: home, "content-type": "application/json" } });
    assert.equal(missingOrigin.status, 403);
    await missingOrigin.text();
    assert.equal(calls, 0);
    for (const kind of ["wrong-device", "revoked", "expired", "not-current", "suspicious", "unavailable"]) {
      const cookie = home + "; test_session=" + kind;
      const expected = kind === "unavailable" ? 503 : 403;
      for (const suffix of ["/sessions", "/runs/run1/events"]) {
        const denied = await call(suffix, { headers: { cookie } });
        assert.equal(denied.status, expected, kind + suffix);
        await denied.text();
      }
      const deniedWrite = await call("/auth/login", { method: "POST", body: "{}", headers: { cookie, origin, "content-type": "application/json" } });
      assert.equal(deniedWrite.status, expected, kind + " login");
      await deniedWrite.text();
      assert.equal(calls, 0, "denied sessions never reach the upstream");
    }
    const login = await call("/auth/login", { method: "POST", body: '{"token":"test-only"}', headers: { cookie: home + "; dm_agent_session=untrusted", origin, "content-type": "application/json", authorization: "Bearer do-not-forward" } });
    assert.equal(login.status, 200);
    const set = login.headers.get("set-cookie") ?? "";
    assert.match(set, /devmoter_home_agent_session=/);
    assert.match(set, /; Secure/);
    assert.ok(set.includes("Path=" + prefix + "/"));
    assert.equal(last?.headers.get("authorization"), null);
    assert.equal(last?.headers.get("cookie"), null);
    assert.equal(last?.headers.get("origin"), "http://127.0.0.1:8650");
    const agent = set.split(";")[0];
    assert.equal((await call("/sessions", { headers: { cookie: home + "; " + agent } })).status, 200);
    assert.equal(last?.headers.get("cookie"), "dm_agent_session=" + agentSid);
    assert.equal((await call("/sessions", { headers: { cookie: home.replace("home1", "home-rotated") + "; " + agent } })).status, 200);
    assert.equal((await call("/sessions", { headers: { cookie: home.replace("home1", "home2") + "; " + agent } })).status, 401);
    assert.equal((await call("/sessions", { headers: { cookie: home.replace("device1", "device2") + "; " + agent } })).status, 401);
    const stream = await call("/runs/run1/events", { headers: { cookie: home + "; " + agent, "last-event-id": "1" } });
    assert.equal(stream.status, 200);
    assert.match(await stream.text(), /run.completed/);
    assert.equal(last?.headers.get("last-event-id"), "1");
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});


test("opt-in Agent delegation uses only the dedicated file and current configured HOME owner", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dm-agent-sso-"));
  const file = join(dir, "token");
  const token = "dsasvc_" + "a".repeat(64);
  await writeFile(file, token, { mode: 0o600 });
  let calls = 0;
  let valid = true;
  let user = "owner";
  let logout = 0;
  const auth: Pick<HomeAuth, "mode" | "check" | "handle"> = {
    mode: "required",
    check: async req => valid && req.headers.cookie ? {
      id: "session", user, method: "password", mfa: false, thisDevice: true,
      issuedAt: "", expiresAt: "", lastSeen: "", state: "active", current: true, suspicious: false
    } : "none",
    handle: async (_req, res, sub) => {
      assert.equal(sub, "/logout"); logout++; valid = false;
      res.setHeader("Content-Type", "application/json"); res.end('{"ok":true}');
    }
  };
  const gateway = createAgentWorkspaceGateway({
    DEVMOTER_HOME_AGENT_URL: "http://127.0.0.1:8650",
    DEVMOTER_HOME_AGENT_SSO: "1", DEVMOTER_SECURITY_AGENT_SIGN_IN_USER: "owner",
    DEVMOTER_HOME_AGENT_SSO_TOKEN_FILE: file
  }, auth, async (_url, init) => {
    calls++;
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("x-devmoter-home-delegation"), token);
    assert.equal(headers.get("authorization"), null);
    assert.equal(headers.get("cookie"), null);
    return Response.json({ authenticated: true });
  });
  const server = createServer((req, res) => { void gateway(req, res, new URL(req.url ?? "/", origin)); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const endpoint = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  const cookie = "devmoter_home_session=home1; devmoter_home_device=device1";
  const call = (suffix: string, init: RequestInit = {}) => fastLoopbackFetch(endpoint + prefix + suffix, {
    ...init, headers: { host: "pc.example.ts.net", ...(init.headers as Record<string, string>) }
  });
  try {
    assert.equal((await call("/auth/status")).status, 401);
    user = "other";
    assert.equal((await call("/auth/status", { headers: { cookie } })).status, 403);
    user = "owner";
    assert.equal(calls, 0);
    const status = await call("/auth/status", { headers: { cookie, authorization: "Bearer ignored", "x-devmoter-home-delegation": "untrusted" } });
    assert.deepEqual(await status.json(), { authenticated: true });
    assert.equal(status.headers.get("set-cookie"), null);
    assert.equal(calls, 1);
    const end = await call("/auth/logout", { method: "POST", body: "{}", headers: { cookie, origin, "content-type": "application/json" } });
    assert.deepEqual(await end.json(), { ok: true });
    assert.equal(logout, 1);
    assert.equal((await call("/sessions", { headers: { cookie } })).status, 401);
    assert.equal(calls, 1);
    valid = true;
    await rm(file);
    assert.equal((await call("/auth/status", { headers: { cookie } })).status, 503);
    assert.equal(calls, 1);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});
