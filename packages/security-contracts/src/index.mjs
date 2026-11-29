import { readFileSync } from 'node:fs';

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
