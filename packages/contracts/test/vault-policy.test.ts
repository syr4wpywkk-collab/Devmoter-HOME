import test from "node:test";
import assert from "node:assert/strict";
import {
  buildVaultCspHeader,
  evaluateVaultOriginPolicy,
  evaluateVaultAuthGate,
  validateVaultItemInput,
  evaluateStorageWriteSafety,
  VAULT_ITEM_CATEGORIES,
} from "../src/vault-policy.ts";

test("Vault CSP denies default sources and framing", () => {
  const csp = buildVaultCspHeader();
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /connect-src 'self'/);
});

test("Vault origin policy allows isolated loopback origin with Strict HttpOnly cookie and 0600 file", () => {
  const res = evaluateVaultOriginPolicy({
    requestOrigin: "http://127.0.0.1:4319",
    vaultOrigin: "http://127.0.0.1:4319",
    homeOrigin: "http://127.0.0.1:4317",
    cookieSameSite: "Strict",
    cookieHttpOnly: true,
    fileModeOctal: 0o600,
  });
  assert.deepEqual(res, { allowed: true, reason: "ok" });
});

test("Vault origin policy fails closed on shared HOME origin, non-loopback, weak cookie, or open file mode", () => {
  assert.equal(
    evaluateVaultOriginPolicy({
      requestOrigin: "http://127.0.0.1:4317",
      vaultOrigin: "http://127.0.0.1:4317",
      homeOrigin: "http://127.0.0.1:4317",
      cookieSameSite: "Strict",
      cookieHttpOnly: true,
    }).reason,
    "origin-not-isolated-from-home",
  );

  assert.equal(
    evaluateVaultOriginPolicy({
      requestOrigin: "https://vault.example.com",
      vaultOrigin: "https://vault.example.com",
      homeOrigin: "http://127.0.0.1:4317",
      cookieSameSite: "Strict",
      cookieHttpOnly: true,
    }).reason,
    "non-loopback-origin-denied",
  );

  assert.equal(
    evaluateVaultOriginPolicy({
      requestOrigin: "http://127.0.0.1:4319",
      vaultOrigin: "http://127.0.0.1:4319",
      homeOrigin: "http://127.0.0.1:4317",
      cookieSameSite: "Lax",
      cookieHttpOnly: true,
    }).reason,
    "insecure-cookie-policy",
  );

  assert.equal(
    evaluateVaultOriginPolicy({
      requestOrigin: "http://127.0.0.1:4319",
      vaultOrigin: "http://127.0.0.1:4319",
      homeOrigin: "http://127.0.0.1:4317",
      cookieSameSite: "Strict",
      cookieHttpOnly: true,
      fileModeOctal: 0o644,
    }).reason,
    "file-permissions-too-open",
  );
});

test("Vault auth gate enforces Security Agent, independent passphrase, device/principal, expiry, and reauth", () => {
  const base = {
    securityAgentRunning: true,
    homeAuthenticated: true,
    vaultPassphraseVerified: true,
    mfaRequired: true,
    mfaVerified: true,
    reauthVerified: false,
    principalMatch: true,
    deviceMatch: true,
    nowEpochSec: 1000,
    expiresAtEpochSec: 2000,
    failedAttempts: 0,
    maxAttempts: 5,
    operation: "list" as const,
  };

  assert.deepEqual(evaluateVaultAuthGate(base), { allowed: true, reason: "ok" });
  assert.equal(evaluateVaultAuthGate({ ...base, securityAgentRunning: false }).reason, "security-agent-stopped");
  assert.equal(evaluateVaultAuthGate({ ...base, vaultPassphraseVerified: false }).reason, "vault-passphrase-required");
  assert.equal(evaluateVaultAuthGate({ ...base, mfaVerified: false }).reason, "mfa-required");
  assert.equal(evaluateVaultAuthGate({ ...base, deviceMatch: false }).reason, "principal-or-device-mismatch");
  assert.equal(evaluateVaultAuthGate({ ...base, nowEpochSec: 2000 }).reason, "session-expired");
  assert.equal(evaluateVaultAuthGate({ ...base, failedAttempts: 5 }).reason, "attempt-limit-exceeded");
  assert.equal(evaluateVaultAuthGate({ ...base, operation: "reveal" }).reason, "reauth-required");
  assert.deepEqual(evaluateVaultAuthGate({ ...base, operation: "reveal", reauthVerified: true }), {
    allowed: true,
    reason: "ok",
  });
});

test("Vault item validation and storage write safety enforce categories and fail-closed on corruption/lock/ENOSPC", () => {
  for (const category of VAULT_ITEM_CATEGORIES) {
    assert.deepEqual(
      validateVaultItemInput({ name: `synthetic-${category}`, category, value: "synthetic-secret-value" }),
      { allowed: true, reason: "ok" },
    );
  }
  assert.equal(
    validateVaultItemInput({ name: "", category: "password", value: "x" }).reason,
    "invalid-item-name",
  );
  assert.equal(
    validateVaultItemInput({ name: "k", category: "unknown_cat", value: "x" }).reason,
    "unsupported-item-category",
  );
  assert.equal(
    validateVaultItemInput({ name: "k", category: "password", value: "" }).reason,
    "invalid-item-value",
  );

  assert.deepEqual(
    evaluateStorageWriteSafety({ lockAcquired: true, storeCorrupted: false, diskSpaceSufficient: true }),
    { allowed: true, reason: "ok" },
  );
  assert.equal(
    evaluateStorageWriteSafety({ lockAcquired: true, storeCorrupted: true, diskSpaceSufficient: true }).reason,
    "vault-store-corrupted",
  );
  assert.equal(
    evaluateStorageWriteSafety({ lockAcquired: false, storeCorrupted: false, diskSpaceSufficient: true }).reason,
    "vault-busy",
  );
  assert.equal(
    evaluateStorageWriteSafety({ lockAcquired: true, storeCorrupted: false, diskSpaceSufficient: false }).reason,
    "insufficient-disk-space",
  );
});
