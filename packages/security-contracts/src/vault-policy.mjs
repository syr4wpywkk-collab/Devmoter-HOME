/**
 * Vault security policy helpers for #375, #376, #377, and #378.
 * Fail-closed by default: missing or unverified fields are rejected.
 */

const SHA256_HEX = /^[a-f0-9]{64}$/i;

const SECRET_PATTERNS = [
  { label: 'openai_style_key', regex: /\bsk-[A-Za-z0-9_-]{12,}\b/g },
  { label: 'github_token', regex: /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g },
  { label: 'bearer_token', regex: /\bBearer\s+[A-Za-z0-9._-]{12,}/gi },
  { label: 'pem_private_key', regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
  { label: 'synthetic_secret', regex: /\bSYNTHETIC_SECRET_[A-Za-z0-9_-]+\b/g },
];

/**
 * Validates a local encrypted Vault backup manifest (#375).
 * Enforces encryption, recovery-key separation, local-only storage, and checksum format.
 */
export function validateBackupManifest(manifest) {
  const errors = [];
  if (!manifest || typeof manifest !== 'object') {
    return { ok: false, errors: ['manifest must be an object'] };
  }
  if (manifest.encrypted !== true) errors.push('backup must remain encrypted');
  if (manifest.recoveryKeySeparated !== true) errors.push('recovery key must not be stored only inside vault');
  if (manifest.localOnly !== true) errors.push('backup must be local-only');
  if (!Number.isInteger(manifest.formatVersion) || manifest.formatVersion < 1) {
    errors.push('invalid formatVersion');
  }
  if (!Number.isInteger(manifest.vaultSchemaVersion) || manifest.vaultSchemaVersion < 1) {
    errors.push('invalid vaultSchemaVersion');
  }
  if (typeof manifest.checksumSha256 !== 'string' || !SHA256_HEX.test(manifest.checksumSha256)) {
    errors.push('invalid checksumSha256');
  }
  if (
    typeof manifest.targetPath !== 'string' ||
    manifest.targetPath.trim() === '' ||
    manifest.targetPath.includes('..')
  ) {
    errors.push('invalid targetPath');
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Validates a Vault/Broker migration plan (#376).
 * Requires explicit owner approval, verified pre-migration backup, and rollback plan.
 */
export function validateMigrationPlan(plan) {
  const errors = [];
  if (!plan || typeof plan !== 'object') {
    return { ok: false, errors: ['plan must be an object'] };
  }
  if (plan.explicitApproval !== true) errors.push('explicit owner approval required');
  if (plan.backupVerified !== true) errors.push('pre-migration backup verification required');
  if (plan.preserveExistingBroker !== true) errors.push('existing broker compatibility must be preserved');
  if (typeof plan.rollbackPlanId !== 'string' || plan.rollbackPlanId.trim() === '') {
    errors.push('rollbackPlanId required');
  }
  if (plan.usesProductionSecrets !== false) errors.push('production secrets prohibited in migration validation');
  return { ok: errors.length === 0, errors };
}

/**
 * Scans text for secret-like patterns without returning the matched secret values (#377).
 */
export function scanForSecretLeak(text) {
  const input = String(text ?? '');
  const matches = [];
  for (const { label, regex } of SECRET_PATTERNS) {
    regex.lastIndex = 0;
    if (regex.test(input)) {
      matches.push(label);
    }
  }
  return { leaked: matches.length > 0, matches };
}

/**
 * Redacts secret-like patterns from text for logs and error messages (#377).
 */
export function redactSecrets(text) {
  let output = String(text ?? '');
  for (const { regex } of SECRET_PATTERNS) {
    regex.lastIndex = 0;
    output = output.replace(regex, '[REDACTED]');
  }
  return output;
}

/**
 * Evaluates whether Vault features may be released or enabled by default (#378).
 * Fails closed: any missing verification or unresolved critical finding blocks release.
 */
export function evaluateVaultReleaseGate(status) {
  const blockers = [];
  if (!status || typeof status !== 'object') {
    return { approved: false, defaultEnabled: false, blockers: ['status must be an object'] };
  }
  if (status.threatModelReviewed !== true) blockers.push('threatModelReviewed');
  if (status.syntheticTestsPassed !== true) blockers.push('syntheticTestsPassed');
  if (typeof status.criticalFindings !== 'number' || status.criticalFindings > 0) {
    blockers.push('criticalFindings');
  }
  if (status.hardwareVerifiedArm64 !== true) blockers.push('hardwareVerifiedArm64');
  if (status.hardwareVerifiedX86_64 !== true) blockers.push('hardwareVerifiedX86_64');
  if (status.hardwareVerifiedMobileOrChromebook !== true) {
    blockers.push('hardwareVerifiedMobileOrChromebook');
  }
  if (status.independentAuditCompleted !== true) blockers.push('independentAuditCompleted');

  const approved = blockers.length === 0;
  return { approved, defaultEnabled: approved, blockers };
}
