import test from "node:test";
import assert from "node:assert/strict";
import {
  evaluateVaultAiAccess,
  toVaultAiMetadata,
  validateKdfParams,
  validateVaultEnvelopeHeader,
  VAULT_CRYPTO_POLICY,
  type VaultEntryInternal,
} from "../src/vault-policy.ts";

test("Vault AI access denies by default and forbids secret/write/unlock actions", () => {
  assert.deepEqual(
    evaluateVaultAiAccess({
      action: "read_metadata",
      entryAiReadable: false,
    }),
    {
      allowed: false,
      reason: "entry is not explicitly permitted for AI metadata read",
    }
  );

  for (const action of ["read_secret", "write", "unlock"] as const) {
    const decision = evaluateVaultAiAccess({
      action,
      entryAiReadable: true,
    });
    assert.equal(decision.allowed, false);
  }
});

test("Vault AI access requires separate explicit permission for external AI transmission", () => {
  const denied = evaluateVaultAiAccess({
    action: "read_metadata",
    entryAiReadable: true,
    externalAiTransmission: true,
    externalAiExplicitlyPermitted: false,
  });
  assert.equal(denied.allowed, false);

  const allowed = evaluateVaultAiAccess({
    action: "read_metadata",
    entryAiReadable: true,
    externalAiTransmission: true,
    externalAiExplicitlyPermitted: true,
  });
  assert.equal(allowed.allowed, true);
});

test("toVaultAiMetadata strips sensitive fields and returns null when not permitted", () => {
  const syntheticEntry: VaultEntryInternal = {
    id: "entry_synth_01",
    name: "Synthetic Service",
    serviceName: "example-service",
    category: "api_key",
    username: "synthetic-user",
    email: "synthetic@example.invalid",
    secret: "SYNTHETIC_NOT_A_REAL_SECRET",
    body: "synthetic note",
    aiReadable: true,
  };

  const metadata = toVaultAiMetadata(syntheticEntry);
  assert.deepEqual(metadata, {
    id: "entry_synth_01",
    name: "Synthetic Service",
    serviceName: "example-service",
    category: "api_key",
    exists: true,
  });
  assert.equal("secret" in (metadata ?? {}), false);
  assert.equal("username" in (metadata ?? {}), false);
  assert.equal("email" in (metadata ?? {}), false);
  assert.equal("body" in (metadata ?? {}), false);

  assert.equal(
    toVaultAiMetadata({ ...syntheticEntry, aiReadable: false }),
    null
  );
});

test("validateKdfParams enforces Argon2id resource bounds", () => {
  assert.equal(
    validateKdfParams({
      memoryCostKiB: VAULT_CRYPTO_POLICY.kdf.minMemoryCostKiB,
      timeCost: VAULT_CRYPTO_POLICY.kdf.minTimeCost,
      parallelism: VAULT_CRYPTO_POLICY.kdf.minParallelism,
    }).valid,
    true
  );

  assert.equal(
    validateKdfParams({
      memoryCostKiB: VAULT_CRYPTO_POLICY.kdf.minMemoryCostKiB - 1,
      timeCost: 2,
      parallelism: 1,
    }).valid,
    false
  );

  assert.equal(
    validateKdfParams({
      memoryCostKiB: VAULT_CRYPTO_POLICY.kdf.maxMemoryCostKiB + 1,
      timeCost: 2,
      parallelism: 1,
    }).valid,
    false
  );
});

test("validateVaultEnvelopeHeader rejects unsupported version, AEAD, or nonce length", () => {
  assert.equal(
    validateVaultEnvelopeHeader({
      formatVersion: 1,
      aead: "xchacha20-poly1305",
      keyGeneration: 1,
      nonceBytes: 24,
    }).valid,
    true
  );

  assert.equal(
    validateVaultEnvelopeHeader({
      formatVersion: 99,
      aead: "xchacha20-poly1305",
      keyGeneration: 1,
      nonceBytes: 24,
    }).valid,
    false
  );

  assert.equal(
    validateVaultEnvelopeHeader({
      formatVersion: 1,
      aead: "aes-256-ecb",
      keyGeneration: 1,
      nonceBytes: 24,
    }).valid,
    false
  );

  assert.equal(
    validateVaultEnvelopeHeader({
      formatVersion: 1,
      aead: "xchacha20-poly1305",
      keyGeneration: 0,
      nonceBytes: 24,
    }).valid,
    false
  );
});
