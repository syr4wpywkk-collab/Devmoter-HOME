import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import type { HomeAuth } from "../server/home-auth.ts";
import { FAST_UI_API, createFastUiGateway } from "../server/fast-ui-gateway.ts";

const origin = "https://pc.example.ts.net";

function makeCall(port: number) {
  return (method: string, path: string, headers: Record<string, string> = {}, body?: string) =>
    new Promise<{ status: number; json: unknown }>((resolve, reject) => {
      const req = request(
        { hostname: "127.0.0.1", port, path: FAST_UI_API + path, method, headers: { host: "pc.example.ts.net", ...headers } },
        res => {
          const chunks: Buffer[] = [];
          res.on("data", c => chunks.push(Buffer.from(c)));
          res.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            try {
              resolve({ status: res.statusCode ?? 0, json: raw ? JSON.parse(raw) : null });
            } catch {
              resolve({ status: res.statusCode ?? 0, json: raw });
            }
          });
        }
      );
      req.on("error", reject);
      req.end(body);
    });
}

test("FAST gateway contract: rejects revoked, suspicious, other-device, and malformed requests", async () => {
  let sessionState: "active" | "revoked" = "active";
  let suspicious = false;
  let thisDevice = true;

  const auth: Pick<HomeAuth, "mode" | "check"> = {
    mode: "required",
    check: async () => ({
      id: "sess-1",
      user: "owner",
      method: "password",
      mfa: true,
      thisDevice,
      issuedAt: "",
      expiresAt: "",
      lastSeen: "",
      state: sessionState,
      current: true,
      suspicious,
    }),
  };

  const env = {
    DEVMOTER_HOME_FAST_UI_EXPERIMENTAL: "1",
    DEVMOTER_HOME_FAST_URL: "http://127.0.0.1:8787",
    DEVMOTER_HOME_FAST_UI_ORIGIN: origin,
  };

  const fetcher: typeof fetch = async () => Response.json({ ok: true });
  const gateway = createFastUiGateway(env, auth, fetcher);
  const server = createServer((req, res) => { void gateway(req, res); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const call = makeCall(port);
  const home = "devmoter_home_session=home; devmoter_home_device=device";

  try {
    // 1. Revoked / suspicious / other-device sessions are rejected with 403
    sessionState = "revoked";
    assert.equal((await call("GET", "/projects", { cookie: home })).status, 403);
    sessionState = "active";

    suspicious = true;
    assert.equal((await call("GET", "/projects", { cookie: home })).status, 403);
    suspicious = false;

    thisDevice = false;
    assert.equal((await call("GET", "/projects", { cookie: home })).status, 403);
    thisDevice = true;

    // 2. Non-JSON content-type and malformed JSON are rejected
    assert.equal((await call("POST", "/codex/rpc", { cookie: home, origin, "content-type": "text/plain" }, "{}")).status, 415);
    assert.equal((await call("POST", "/codex/rpc", { cookie: home, origin, "content-type": "application/json" }, "{bad")).status, 400);

    // 3. Operation ID mismatch on turn/start is rejected
    const mismatchBody = JSON.stringify({
      method: "turn/start",
      params: { threadId: "t-1", clientUserMessageId: "op-a", input: [{ type: "text", text: "hi" }] },
    });
    assert.equal(
      (await call("POST", "/codex/rpc", { cookie: home, origin, "content-type": "application/json", "x-pocket-operation-id": "op-b" }, mismatchBody)).status,
      400
    );

    // 4. Approval acceptance is refused in basic mode (only decline is allowed)
    assert.equal(
      (await call("POST", "/codex/approval", { cookie: home, origin, "content-type": "application/json", "x-pocket-operation-id": "op-1" }, JSON.stringify({ id: "1", decision: "approve" }))).status,
      403
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("FAST gateway contract: returns 502 when upstream FAST is unavailable", async () => {
  const auth: Pick<HomeAuth, "mode" | "check"> = {
    mode: "required",
    check: async () => ({
      id: "sess-1",
      user: "owner",
      method: "password",
      mfa: true,
      thisDevice: true,
      issuedAt: "",
      expiresAt: "",
      lastSeen: "",
      state: "active",
      current: true,
      suspicious: false,
    }),
  };
  const env = {
    DEVMOTER_HOME_FAST_UI_EXPERIMENTAL: "1",
    DEVMOTER_HOME_FAST_URL: "http://127.0.0.1:8787",
    DEVMOTER_HOME_FAST_UI_ORIGIN: origin,
  };
  const failingFetcher: typeof fetch = async () => {
    throw new Error("ECONNREFUSED");
  };
  const gateway = createFastUiGateway(env, auth, failingFetcher);
  const server = createServer((req, res) => { void gateway(req, res); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const call = makeCall(port);
  try {
    const res = await call("GET", "/projects", { cookie: "devmoter_home_session=home; devmoter_home_device=device" });
    assert.equal(res.status, 502);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
