import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExternalAuth } from "../server/external-auth.mjs";
import { isHomeSsoSession, watchHomeSsoResponse } from "../server/home-sso.mjs";

test("verified FAST passkey step-up keeps HOME parent and rotates cookie", async t => {
  const dir = await mkdtemp(join(tmpdir(), "fast-sso-step-up-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let alive = true;
  const auth = new ExternalAuth({ configDir: dir, publicOrigin: "https://fast.test.ts.net", verifySession: async s => alive && isHomeSsoSession(s) });
  const req = { headers: { host: "fast.test.ts.net" }, socket: {} };
  const first = await auth.createSession(req, { provider: "devmoter", subject: "owner", login: "owner" }, { assurance: "home-mfa" });
  const old = { ...req, headers: { ...req.headers, cookie: first.cookie.split(";")[0] } };
  const next = await auth.passkeyLogin(old);
  assert.equal(next.session.id, first.session.id);
  assert.equal(next.session.expiresAt, first.session.expiresAt);
  assert.equal(next.session.assurance, "home-passkey");
  assert.notEqual(next.cookie.split(";")[0], first.cookie.split(";")[0]);
  assert.equal(await auth.session(old), null);
  const current = { ...req, headers: { ...req.headers, cookie: next.cookie.split(";")[0] } };
  assert.equal((await auth.session(current))?.assurance, "home-passkey");
  alive = false;
  assert.equal(await auth.session(current), null);
  await assert.rejects(auth.passkeyLogin(current), /HOME authorization ended/);
});

test("native response watcher closes on parent loss and removes listeners", async () => {
  const res = new EventEmitter();
  res.destroyed = false; res.writableEnded = false;
  res.destroy = () => { res.destroyed = true; res.emit("close"); };
  let calls = 0;
  const stop = watchHomeSsoResponse(res, async () => ++calls < 2, 5);
  try {
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(res.destroyed, true);
    assert.equal(calls, 2);
    assert.equal(res.listenerCount("close"), 0);
    assert.equal(res.listenerCount("finish"), 0);
  } finally { stop(); }
});
