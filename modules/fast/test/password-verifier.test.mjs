import assert from "node:assert/strict";
import test from "node:test";
import {
  createPasswordVerifier,
  isPasswordVerifier,
  verifyPassword,
  PasswordKdfBusyError,
} from "../server/password-verifier.mjs";

const password = "synthetic-fixture-only-0123456789";

test("scrypt verifier uses independent salts and rejects incorrect passwords", async () => {
  const first = await createPasswordVerifier(password);
  const second = await createPasswordVerifier(password);
  assert.ok(isPasswordVerifier(first));
  assert.ok(isPasswordVerifier(second));
  assert.ok(first !== second);
  assert.ok(!first.includes(password));
  assert.equal(await verifyPassword(password, first), true);
  assert.equal(await verifyPassword(password + "!", first), false);
  assert.equal(await verifyPassword(password, second), true);
});

test("unknown profiles and malformed records fail closed", async () => {
  const record = await createPasswordVerifier(password);
  for (const bad of [
    null,
    "",
    record.replace(":v1:", ":v2:"),
    record.replace(":32768:", ":65536:"),
    record + "=",
    record + ":extra",
    record.slice(0, -1),
    "x".repeat(10000),
  ]) {
    assert.equal(isPasswordVerifier(bad), false);
    assert.equal(await verifyPassword(password, bad), false);
  }
  await assert.rejects(createPasswordVerifier("short"), /Invalid authentication password/);
  assert.equal(await verifyPassword("界".repeat(400), record), false);
});

test("KDF saturation is bounded and the slot is released", async () => {
  const record = await createPasswordVerifier(password);
  const first = verifyPassword(password, record);
  await assert.rejects(verifyPassword(password, record), PasswordKdfBusyError);
  assert.equal(await first, true);
  assert.equal(await verifyPassword(password, record), true);
});
