import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HomeAuth, AuthFetcher } from "../server/home-auth.ts";
import { handleFastChatSend } from "../server/fast-chat-read.ts";

const input = { version: 1, backend: "codex", action: "send-message", threadId: "thread-1", requestId: "request-1", text: "hello" };
const ticket = "dsachat_" + "a".repeat(64);
const credential = "dsasvc_" + "b".repeat(64);

test("send gateway checks origin, enable flags and live auth; never retries an uncertain send", async () => {
  const dir = await mkdtemp(join(tmpdir(), "home-send-"));
  const file = join(dir, "service-token");
  await writeFile(file, credential, { mode: 0o600 });
  const env = { DEVMOTER_HOME_FAST_CHAT: "1", DEVMOTER_HOME_FAST_SEND: "1", DEVMOTER_HOME_FAST_URL: "http://127.0.0.1:8787", DEVMOTER_HOME_SERVICE_TOKEN_FILE: file };
  let mintCount = 0, sendCount = 0, mode = "success";
  const auth: HomeAuth = {
    mode: "required",
    handle: async () => {},
    mintFastRead: async () => ({ status: 403 }),
    mintFastInterrupt: async () => ({ status: 403 }),
    mintFastDecline: async () => ({ status: 403 }),
    mintFastAccept: async () => ({ status: 403 }),
    mintFastSend: async (_req, thread, request, text) => {
      mintCount++;
      assert.deepEqual([thread, request, text], [input.threadId, input.requestId, input.text]);
      return mode === "denied" ? { status: 403 } : { ticket };
    },
    check: async () => mode === "revoked" ? "none" : {
      id: "session", user: "owner", method: "passkey", mfa: true, thisDevice: true,
      issuedAt: "", expiresAt: "", lastSeen: "", state: "active", current: true, suspicious: false
    }
  };
  const upstream: AuthFetcher = async (url, init) => {
    sendCount++;
    assert.equal(url.href, "http://127.0.0.1:8787/v1/home/chat/send");
    assert.equal(init.redirect, "manual");
    assert.equal(init.headers.authorization, "Bearer " + credential);
    assert.deepEqual(JSON.parse(init.body ?? ""), { ...input, ticket });
    if (mode === "lost") throw new Error("lost");
    return new Response(JSON.stringify({ version: 1, backend: "codex", accepted: true, turnId: "turn-1", ticket: "never-return" }));
  };
  const server = createServer((req, res) => { void handleFastChatSend(req, res, auth, env, upstream); });
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    const origin = "http://127.0.0.1:" + addr.port;
    const send = (source = origin) => fetch(origin, { method: "POST", headers: { origin: source, "content-type": "application/json" }, body: JSON.stringify(input) });
    env.DEVMOTER_HOME_FAST_SEND = "0";
    assert.equal((await send()).status, 404);
    env.DEVMOTER_HOME_FAST_SEND = "1";
    assert.equal((await send("https://foreign.example")).status, 403);
    assert.equal(mintCount, 0);
    mode = "denied";
    assert.equal((await send()).status, 403);
    assert.equal(sendCount, 0);
    mode = "success";
    const ok = await send();
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { version: 1, backend: "codex", accepted: true, turnId: "turn-1", requestId: "request-1" });
    mode = "lost";
    const lost = await send();
    assert.equal(lost.status, 503);
    assert.equal((await lost.json()).outcome, "unknown");
    assert.equal(sendCount, 2);
    mode = "revoked";
    const revoked = await send();
    assert.equal(revoked.status, 401);
    assert.equal((await revoked.json()).outcome, "unknown");
    assert.equal(sendCount, 3);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});
