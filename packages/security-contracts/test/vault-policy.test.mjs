import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateBackupManifest,
  validateMigrationPlan,
  scanForSecretLeak,
  redactSecrets,
  evaluateVaultReleaseGate,
} from '../src/vault-policy.mjs';

test('validateBackupManifest accepts valid encrypted local backup with separated recovery key (#375)', () => {
  const res = validateBackupManifest({
    encrypted: true,
    recoveryKeySeparated: true,
    localOnly: true,
    formatVersion: 1,
    vaultSchemaVersion: 1,
    checksumSha256: 'a'.repeat(64),
    targetPath: '/var/lib/devmoter/backups/vault-20261202.enc',
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.errors, []);
});

test('validateBackupManifest rejects unencrypted, non-separated, remote, or traversal manifests (#375)', () => {
  const res = validateBackupManifest({
    encrypted: false,
    recoveryKeySeparated: false,
    localOnly: false,
    formatVersion: 0,
    vaultSchemaVersion: 0,
    checksumSha256: 'bad',
    targetPath: '../outside/vault.enc',
  });
  assert.equal(res.ok, false);
  assert.ok(res.errors.includes('backup must remain encrypted'));
  assert.ok(res.errors.includes('recovery key must not be stored only inside vault'));
  assert.ok(res.errors.includes('backup must be local-only'));
  assert.ok(res.errors.includes('invalid checksumSha256'));
  assert.ok(res.errors.includes('invalid targetPath'));
});

test('validateMigrationPlan requires explicit approval, backup, broker compat, rollback, and no prod secrets (#376)', () => {
  const valid = validateMigrationPlan({
    explicitApproval: true,
    backupVerified: true,
    preserveExistingBroker: true,
    rollbackPlanId: 'rb-2026-001',
    usesProductionSecrets: false,
  });
  assert.equal(valid.ok, true);

  const denied = validateMigrationPlan({
    explicitApproval: false,
    backupVerified: false,
    preserveExistingBroker: false,
    rollbackPlanId: '',
    usesProductionSecrets: true,
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.errors.length, 5);
});

test('scanForSecretLeak and redactSecrets detect and mask synthetic secrets without exposing values (#377)', () => {
  const synthetic = 'SYNTHETIC_SECRET_test_only_12345';
  const logLine = `error: failed with token ${synthetic} and Bearer abcdefghijklmnop`;
  const scan = scanForSecretLeak(logLine);
  assert.equal(scan.leaked, true);
  assert.ok(scan.matches.includes('synthetic_secret'));
  assert.ok(scan.matches.includes('bearer_token'));

  const redacted = redactSecrets(logLine);
  assert.equal(redacted.includes(synthetic), false);
  assert.equal(redacted.includes('abcdefghijklmnop'), false);
  assert.ok(redacted.includes('[REDACTED]'));
});

test('evaluateVaultReleaseGate blocks release and default-enablement when hardware or audit is unverified (#378)', () => {
  const blocked = evaluateVaultReleaseGate({
    threatModelReviewed: true,
    syntheticTestsPassed: true,
    criticalFindings: 0,
    hardwareVerifiedArm64: false,
    hardwareVerifiedX86_64: false,
    hardwareVerifiedMobileOrChromebook: false,
    independentAuditCompleted: false,
  });
  assert.equal(blocked.approved, false);
  assert.equal(blocked.defaultEnabled, false);
  assert.deepEqual(blocked.blockers, [
    'hardwareVerifiedArm64',
    'hardwareVerifiedX86_64',
    'hardwareVerifiedMobileOrChromebook',
    'independentAuditCompleted',
  ]);
});
