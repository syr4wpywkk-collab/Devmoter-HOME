import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("settings surfaces authentication state and the auth-off warning (#486)", () => {
  const page = readFileSync(new URL("../src/pages/SimplePages.tsx", import.meta.url), "utf8");
  const messages = readFileSync(new URL("../src/i18n/messages.ts", import.meta.url), "utf8");
  for (const key of ["settings.auth.title", "settings.auth.modeRequired", "settings.auth.modeOff", "settings.auth.offWarning"]) {
    assert.equal(page.includes(key), true, key);
    assert.equal(messages.includes(`"${key}"`), true, key);
  }
  assert.equal(page.includes('auth.mode === "required"'), true);
  assert.equal(page.includes('role="status"'), true);
});
