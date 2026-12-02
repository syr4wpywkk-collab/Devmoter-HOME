import { test } from "node:test";
import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { revalidateHomeSession, watchHomeSession } from "../server/workspace-session.ts";
import type { HomeAuth } from "../server/home-auth.ts";

const session = { id: "s", user: "owner", method: "password", mfa: false, thisDevice: true, issuedAt: "", expiresAt: "", lastSeen: "", state: "active" as const, current: true, suspicious: false };
test("passive recheck refuses revoked, changed, unavailable and malformed identity", async () => {
  const req = { headers: {} } as IncomingMessage;
  for (const [value, expected] of [
    [session, 200], ["none", 401], ["unavailable", 503],
    [{ ...session, id: "new" }, 403], [{ ...session, user: "other" }, 403],
    [{ ...session, state: "revoked" }, 403], [{ ...session, thisDevice: false }, 403],
    [{ ...session, suspicious: true }, 403], [{ ...session, current: false }, 403]
  ] as const) {
    const check = async () => value as Awaited<ReturnType<HomeAuth["check"]>>;
    assert.equal(await revalidateHomeSession({ check }, req, session), expected);
    assert.equal(req.headers["x-devmoter-background"], "1");
  }
  assert.equal(await revalidateHomeSession({ check: async () => { throw Error("test"); } }, req, session), 503);
});
test("stream watcher aborts on revocation, stops polling and does not refresh the session", async () => {
  const req = { headers: {} } as IncomingMessage;
  let calls = 0;
  const controller = new AbortController();
  const check: HomeAuth["check"] = async () => { calls++; return calls === 1 ? session : "none"; };
  let denied = 0;
  const stop = watchHomeSession({ check }, req, session, controller, () => { denied++; }, 5);
  try {
    await new Promise<void>(resolve => setTimeout(resolve, 80));
    assert.equal(controller.signal.aborted, true);
    assert.equal(denied, 1);
    assert.equal(calls, 2);
    assert.equal(req.headers["x-devmoter-background"], "1");
  } finally { stop(); }
});

test("in-flight check uses verified original session identity instead of replaying a rotated browser token", async () => {
  const req = { headers: { cookie: "devmoter_home_device=home-device" } } as IncomingMessage;
  let calls = 0;
  const auth: Pick<HomeAuth, "check" | "checkWorkspaceSession"> = {
    check: async () => { throw Error("old bearer must not be replayed"); },
    checkWorkspaceSession: async (original, device) => {
      calls++;
      assert.equal(original, session);
      assert.equal(device, "home-device");
      return 200;
    }
  };
  assert.equal(await revalidateHomeSession(auth, req, session), 200);
  assert.equal(calls, 1);
  delete req.headers.cookie;
  assert.equal(await revalidateHomeSession(auth, req, session), 401);
  assert.equal(calls, 1);
});
