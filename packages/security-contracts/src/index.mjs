import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';

export const contracts = Object.freeze(JSON.parse(readFileSync(new URL('../contracts.json', import.meta.url), 'utf8')));

const sets = {
  principalKind: new Set(contracts.principalKinds),
  resourceKind: new Set(contracts.resourceKinds),
  action: new Set(contracts.actions),
  auditOutcome: new Set(contracts.auditOutcomes),
};

const SECRET_KEYS = /pass(word)?|secret|token|api[_-]?key|authorization|cookie|private[_-]?key|recovery[_-]?key/i;

/**
 * Validates an audit record bound for the Security Core. Returns a list of
 * problems; empty means valid. Secret-looking field names are rejected so a
 * product cannot smuggle values into the audit log.
 */
export function validateAuditRecord(r) {
  const errors = [];
  if (!r || typeof r !== 'object') return ['record must be an object'];
  if (!r.actor || !sets.principalKind.has(r.actor.kind) || typeof r.actor.id !== 'string') errors.push('actor');
  for (const k of ['resource', 'module', 'operation', 'result']) {
    if (typeof r[k] !== 'string' || r[k] === '') errors.push(k);
  }
  if (!sets.auditOutcome.has(r.outcome)) errors.push('outcome');
  for (const k of Object.keys(r)) {
    if (SECRET_KEYS.test(k)) errors.push(`forbidden field: ${k}`);
  }
  return errors;
}

/** A finding without full coverage must never be shown as "safe". */
export function coverageLabel(coverage, findingCount) {
  if (coverage === 'scanned') return findingCount === 0 ? 'no findings' : 'findings';
  if (!contracts.coverageStatuses.includes(coverage)) return 'not scanned';
  return { not_scanned: 'not scanned', scanning: 'scanning', failed: 'scan failed', stale: 'stale scan' }[coverage];
}

export function isKnown(kind, value) {
  return sets[kind]?.has(value) ?? false;
}

/**
 * Advisory prompt-injection lint for text imported into an AI context. The
 * markers are shared with the Rust scanner. A match is a signal for validation
 * or isolation, never proof of compromise; server-side permissions remain the
 * enforcement boundary.
 */
export function detectPromptInjection(text) {
  const lower = String(text ?? '').toLowerCase();
  return contracts.promptInjectionMarkers.filter((marker) => lower.includes(marker));
}

const MACHINE_PRINCIPAL_ID = new RegExp(contracts.serviceIdentity.idPattern);
const MODULE_ID = /^[a-z][a-z0-9-]{1,31}$/;

export function isMachinePrincipalId(id) {
  return typeof id === 'string' && MACHINE_PRINCIPAL_ID.test(id);
}

export function parseServicePrincipal(text) {
  if (typeof text !== 'string') return null;
  const at = text.indexOf(':');
  if (at <= 0 || at !== text.lastIndexOf(':')) return null;
  const kind = text.slice(0, at);
  const id = text.slice(at + 1);
  return kind === contracts.serviceIdentity.principalKind && isMachinePrincipalId(id) ? { kind, id } : null;
}

export function servicePrincipalForModule(moduleId) {
  return typeof moduleId === 'string' && MODULE_ID.test(moduleId) ? `service:${moduleId}` : null;
}

export function isLoopbackHost(host) {
  if (typeof host !== 'string') return false;
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (bare === 'localhost') return true;
  const ipVersion = isIP(bare);
  if (ipVersion === 4) return bare.split('.').map(Number)[0] === 127;
  return ipVersion === 6 && (bare === '::1' || bare === '0:0:0:0:0:0:0:1');
}

export function parseBrokerDestination(value) {
  if (typeof value !== 'string' || value.length > contracts.brokerLimits.maxDestinationChars) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.username || url.password || (url.protocol !== 'https:' && url.protocol !== 'http:')) return null;
  const scheme = url.protocol.slice(0, -1);
  const host = url.hostname.toLowerCase();
  if (scheme === 'http' && !isLoopbackHost(host)) return null;
  const port = url.port ? Number(url.port) : scheme === 'https' ? 443 : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { scheme, host, port, origin: `${scheme}://${host}:${port}` };
}

function pathOk(path) {
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || path.length > 2048 || path.includes('?') || path.includes('#') || path.includes('\\')) return false;
  if (![...path].every((c) => c >= '!' && c <= '~')) return false;
  const lower = path.toLowerCase();
  if (lower.includes('%2e') || lower.includes('%2f') || lower.includes('%5c')) return false;
  return !lower.split('/').some((part) => part === '.' || part === '..');
}

export function validateBrokerLeaseRequest(request) {
  const errors = [];
  const r = request && typeof request === 'object' ? request : {};
  if (!parseServicePrincipal(r.holder)) errors.push('holder');
  if (typeof r.secret_id !== 'string' || r.secret_id.length === 0) errors.push('secret_id');
  const purpose = typeof r.purpose === 'string' ? r.purpose.trim() : '';
  if (!purpose || [...purpose].length > contracts.brokerLimits.maxPurposeChars) errors.push('purpose');
  const destinations = Array.isArray(r.destinations) ? r.destinations : [];
  if (!destinations.length || destinations.length > contracts.brokerLimits.maxDestinations || destinations.some((d) => !parseBrokerDestination(d))) errors.push('destinations');
  const operations = Array.isArray(r.operations) ? r.operations : [];
  if (
    !operations.length ||
    operations.length > contracts.brokerLimits.maxOperations ||
    operations.some((op) => typeof op !== 'string' || !op.trim() || [...op.trim()].length > contracts.brokerLimits.maxOperationChars)
  ) {
    errors.push('operations');
  }
  if (r.paths !== undefined && r.paths !== null && (!Array.isArray(r.paths) || !r.paths.length || r.paths.length > contracts.brokerLimits.maxPaths || r.paths.some((p) => !pathOk(p) || p.length > contracts.brokerLimits.maxPathChars))) {
    errors.push('paths');
  }
  for (const [key, max] of [
    ['ttl_minutes', contracts.brokerLimits.maxTtlMs / 60000],
    ['max_uses', contracts.brokerLimits.maxUses],
  ]) {
    if (r[key] !== undefined && (!Number.isInteger(r[key]) || r[key] < 1 || r[key] > max)) errors.push(key);
  }
  if (r.delivery !== undefined && !contracts.brokerDeliveries.includes(r.delivery)) errors.push('delivery');
  if (r.inject !== undefined && !contracts.brokerInjections.includes(r.inject)) errors.push('inject');
  return errors;
}

export function brokerLeaseState(lease, now = Date.now()) {
  if (!lease || typeof lease !== 'object') return 'revoked';
  if (lease.revoked_at != null) return 'revoked';
  if (now >= lease.expires_at) return 'expired';
  if ((lease.uses ?? 0) >= lease.max_uses) return 'used_up';
  return 'active';
}

export function sandboxVerification(sandbox) {
  if (!sandbox || typeof sandbox !== 'object') return { state: 'unreadable', missingChecks: [...contracts.sandboxVerificationChecks], failedChecks: [] };
  const verification = sandbox.verification;
  if (!verification || typeof verification !== 'object') return { state: 'unverified', missingChecks: [...contracts.sandboxVerificationChecks], failedChecks: [] };
  const checks = Array.isArray(verification.checks) ? verification.checks : [];
  const byName = new Map(checks.filter((c) => c && typeof c === 'object').map((c) => [c.name, c.passed === true]));
  const missingChecks = contracts.sandboxVerificationChecks.filter((name) => !byName.has(name));
  const failedChecks = contracts.sandboxVerificationChecks.filter((name) => byName.get(name) === false);
  const backendOk = contracts.sandboxBackends.includes(verification.backend);
  const state = verification.passed === true && backendOk && missingChecks.length === 0 && failedChecks.length === 0 ? 'verified' : 'failed';
  return { state, backend: backendOk ? verification.backend : null, missingChecks, failedChecks };
}

/** Mirrors the Security Agent's session state derivation; it does not validate a token. */
export function sessionState(session, now = Date.now()) {
  if (!session || typeof session !== 'object') return 'revoked';
  if (session.revoked_at != null) return 'revoked';
  if (now >= session.expires_at || now - (session.last_seen ?? 0) >= session.idle_timeout_ms) return 'expired';
  return 'active';
}

/**
 * Advisory least-privilege profile for a catalogued module. Profiles are not
 * permission grants: owners still issue tokens and leases explicitly, and the
 * callee remains responsible for enforcement.
 */
export function moduleSecurityProfile(moduleId) {
  const profile = contracts.moduleSecurityProfiles?.[moduleId];
  return profile ? Object.freeze({ ...profile }) : null;
}

export function moduleAllowsBrokerLease(moduleId) {
  return moduleSecurityProfile(moduleId)?.brokerLeaseHolder === true;
}

export function moduleAllowsSignInDelegation(moduleId) {
  return moduleSecurityProfile(moduleId)?.signInScope === 'owner_explicit';
}

export function moduleDefenseOps(moduleId, { integration = false } = {}) {
  const profile = moduleSecurityProfile(moduleId);
  if (!profile) return [];
  return [...(integration ? profile.integrationOps : profile.selfDefenseOps)];
}

export function moduleDefenseOpAllowed(moduleId, op, options) {
  return contracts.defendedOps.includes(op) && moduleDefenseOps(moduleId, options).includes(op);
}
