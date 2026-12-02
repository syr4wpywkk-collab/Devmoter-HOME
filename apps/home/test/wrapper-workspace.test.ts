import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import type { HomeAuth } from "../server/home-auth.ts";
import { WRAPPER_API, wrapperWorkspaceRoute, wrapperAssetPath, createWrapperWorkspaceGateway } from "../server/wrapper-workspace.ts";

const origin = "https://pc.example.ts.net";
const url = (suffix: string) => new URL(WRAPPER_API + suffix, origin);

test("Wrapper operation allowlist exposes only existing reads and pure architecture preview", () => {
  assert.equal(wrapperWorkspaceRoute("GET", url("/apps/app-1/logs")), "/api/apps/app-1/logs");
  assert.equal(wrapperWorkspaceRoute("GET", url("/activity?limit=300")), "/api/activity?limit=300");
  assert.equal(wrapperWorkspaceRoute("POST", url("/architecture")), "/api/architecture");
  for (const p of ["/apps", "/apps/app-1/build", "/apps/app-1/approve", "/apps/app-1/start", "/analyze", "/exports/x.tar.gz"]) assert.equal(wrapperWorkspaceRoute("POST", url(p)), null);
  for (const p of ["/exports/x.tar.gz", "/apps/a%2Fb/logs", "/apps/a/extra", "/activity?limit=501", "/activity?limit=3&limit=4", "/bootstrap?url=http://localhost"]) assert.equal(wrapperWorkspaceRoute("GET", url(p)), null);
});

test("Only fixed built assets are mounted", () => {
  assert.equal(wrapperAssetPath("/apps/wrapper/"), "/index.html");
  assert.equal(wrapperAssetPath("/apps/wrapper/assets/index-ab12.js"), "/assets/index-ab12.js");
  for (const p of ["/apps/wrapper/%2e%2e/index.html", "/apps/wrapper/assets/a.js/../x.js", "/apps/wrapper/api/bootstrap", "/apps/wrapper/assets/a.js.map", "/apps/wrapper/generated/app.html"]) assert.equal(wrapperAssetPath(p), null);
});

test("Gateway checks HOME owner/device and origin, does not expose CSRF or forward HOME credentials", async () => {
  const csrf = "a".repeat(64);
  let calls: { url: string; headers: Headers }[] = [];
  const auth: Pick<HomeAuth, "mode" | "check"> = {
    mode: "required",
    check: async req => {
      if (!req.headers.cookie) return "none";
      return { id: "owner-session", user: "owner", method: "password", mfa: false, thisDevice: req.headers.cookie === "test=owner", issuedAt: "", expiresAt: "", lastSeen: "", state: "active", current: true, suspicious: false };
    }
  };
  const upstream: typeof fetch = async (target, init) => {
    calls.push({ url: String(target), headers: new Headers(init?.headers) });
    if (String(target).endsWith("/bootstrap")) return Response.json({ csrfToken: csrf, version: "0.1.0" });
    return Response.json({ ok: true });
  };
  const gateway = createWrapperWorkspaceGateway({ DEVMOTER_HOME_WRAPPER_URL: "http://127.0.0.1:8791" }, auth, upstream);
  const server = createServer((req, res) => { void gateway(req, res, new URL(req.url ?? "/", origin)); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const call = (method: string, suffix: string, headers: Record<string, string> = {}, body?: string) => new Promise<{status: number; body: string}>((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port, path: WRAPPER_API + suffix, method, headers: { host: "pc.example.ts.net", ...headers } }, res => {
      let body = ""; res.setEncoding("utf8"); res.on("data", chunk => body += chunk); res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject); req.end(body);
  });
  try {
    assert.equal((await call("GET", "/bootstrap")).status, 401);
    assert.equal((await call("GET", "/bootstrap", { cookie: "test=other" })).status, 403);
    assert.equal((await call("POST", "/architecture", { cookie: "test=owner", origin: "https://evil.example", "x-devmoter-wrapper-preview": "1" })).status, 403);
    assert.equal((await call("POST", "/apps/x/build", { cookie: "test=owner", origin })).status, 404);
    assert.equal(calls.length, 0);
    const boot = await call("GET", "/bootstrap", { cookie: "test=owner", authorization: "Bearer do-not-forward" });
    assert.equal(boot.status, 200);
    assert.deepEqual(JSON.parse(boot.body), { version: "0.1.0" });
    const first = calls[0];
    assert.ok(first);
    assert.equal(first.headers.get("cookie"), null);
    assert.equal(first.headers.get("authorization"), null);
    const preview = await call("POST", "/architecture", { cookie: "test=owner", origin, "x-devmoter-wrapper-preview": "1", "content-type": "application/json" }, "{}");
    assert.equal(preview.status, 200);
    assert.equal(calls.at(-1)?.headers.get("x-csrf-token"), csrf);
    assert.equal(calls.at(-1)?.url, "http://127.0.0.1:8791/api/architecture");
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("Wrapper accepts configured owner only on a current active device session", async () => {
  let calls = 0;
  const auth: Pick<HomeAuth, "mode" | "check"> = {
    mode: "required",
    check: async req => {
      const kind = req.headers.cookie;
      return {
        id: "session", user: kind === "wrong-user" ? "owner" : "devmoter", method: "password",
        mfa: false, thisDevice: kind !== "wrong-device", issuedAt: "", expiresAt: "", lastSeen: "",
        state: kind === "revoked" ? "revoked" : "active", current: kind !== "not-current",
        suspicious: kind === "suspicious"
      };
    }
  };
  const upstream: typeof fetch = async () => { calls++; return Response.json({ version: "test" }); };
  for (const owner of ["devmoter", ""]) {
    const gateway = createWrapperWorkspaceGateway({
      DEVMOTER_SECURITY_AGENT_SIGN_IN_USER: owner,
      DEVMOTER_HOME_WRAPPER_URL: "http://127.0.0.1:8791"
    }, auth, upstream);
    const server = createServer((req, res) => { void gateway(req, res, new URL(req.url ?? "/", origin)); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      for (const kind of ["valid", "wrong-user", "wrong-device", "revoked", "not-current", "suspicious"]) {
        const response = await fetch("http://127.0.0.1:" + port + WRAPPER_API + "/bootstrap", {
          headers: { cookie: kind }
        });
        assert.equal(response.status, owner === "devmoter" && kind === "valid" ? 200 : 403, kind);
        await response.text();
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }
  assert.equal(calls, 1);
});
