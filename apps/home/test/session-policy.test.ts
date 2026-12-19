import test from "node:test";
import assert from "node:assert/strict";
import {
  HOME_DEVICE_MAX_AGE_S,
  HOME_SESSION_COOKIE_PATH,
  HOME_TRUSTED_MAX_AGE_S,
  homeCookieHeader,
  homeSessionMaxAge,
} from "../server/session-policy.ts";

test("HOME auth cookies share one path and attribute policy (#494)", () => {
  assert.equal(HOME_SESSION_COOKIE_PATH, "/api/home/v1/");
  assert.equal(HOME_DEVICE_MAX_AGE_S, 400 * 24 * 60 * 60);
  assert.equal(HOME_TRUSTED_MAX_AGE_S, 30 * 24 * 60 * 60);
  assert.equal(
    homeCookieHeader("devmoter_home_session", "tok", 60, false),
    "devmoter_home_session=tok; Path=/api/home/v1/; HttpOnly; SameSite=Strict; Max-Age=60"
  );
  assert.match(homeCookieHeader("devmoter_home_session", "tok", 60, true), /; Secure$/);
  assert.match(homeCookieHeader("devmoter_home_device", "", 0, false), /; Max-Age=0$/);
  // Clearing a stale cookie elsewhere on this host keeps its old root path.
  assert.equal(
    homeCookieHeader("devmoter_home_session", "", 0, false, "/"),
    "devmoter_home_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0"
  );
});

test("session Max-Age follows the session expiry and never goes negative (#494)", () => {
  const now = Date.parse("2026-12-02T00:00:00Z");
  assert.equal(homeSessionMaxAge("2026-12-02T00:15:00Z", now), 900);
  assert.equal(homeSessionMaxAge("2026-12-01T23:59:00Z", now), 0);
  assert.equal(homeSessionMaxAge("not-a-date", now), 0);
  assert.ok(homeSessionMaxAge("9999-12-31T23:59:59Z", now) <= 2_147_483_647);
});
