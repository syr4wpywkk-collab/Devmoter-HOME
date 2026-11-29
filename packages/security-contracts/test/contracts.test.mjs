import test from 'node:test';
import assert from 'node:assert/strict';
import { contracts, validateAuditRecord, coverageLabel, isKnown } from '../src/index.mjs';
import { toCaslRules } from '../src/casl-adapter.mjs';

test('contract lists are unique and transitions reference known states', () => {
  for (const k of ['principalKinds', 'resourceKinds', 'actions', 'decisionReasons', 'incidentStates', 'invariants']) {
    assert.equal(new Set(contracts[k]).size, contracts[k].length, k);
  }
  for (const [from, tos] of Object.entries(contracts.incidentTransitions)) {
    assert.ok(contracts.incidentStates.includes(from));
    for (const t of tos) assert.ok(contracts.incidentStates.includes(t));
  }
  assert.equal(contracts.invariants.length, 9);
  assert.ok(isKnown('action', 'read') && !isKnown('action', 'sudo'));
});

test('audit records reject secret fields and require the common fields', () => {
  const ok = { actor: { kind: 'user', id: 'owner' }, resource: 'file:a', module: 'fast', operation: 'update', outcome: 'allow', result: 'ok' };
  assert.deepEqual(validateAuditRecord(ok), []);
  assert.ok(validateAuditRecord({ ...ok, api_key: 'x' }).some((e) => e.startsWith('forbidden')));
  assert.ok(validateAuditRecord({ ...ok, password: 'x' }).length > 0);
  assert.ok(validateAuditRecord({ ...ok, outcome: 'maybe' }).includes('outcome'));
  assert.ok(validateAuditRecord({ ...ok, actor: { kind: 'root', id: 'x' } }).includes('actor'));
});

test('unscanned or failed coverage is never labelled safe', () => {
  for (const c of ['not_scanned', 'scanning', 'failed', 'stale', 'bogus']) {
    assert.notEqual(coverageLabel(c, 0), 'no findings', c);
  }
  assert.equal(coverageLabel('scanned', 0), 'no findings');
});

test('CASL adapter: denials win, core-only conditions are never shown as allowed', () => {
  const rules = toCaslRules(
    [
      { grant_id: 'g1', inverted: false, actions: ['read', 'update'], resource: { kind: 'file', id: 'docs/*', project: 'p1' }, requires_capability: false },
      { grant_id: 'g2', inverted: true, actions: ['read'], resource: { kind: 'file', id: 'docs/secret.md', project: 'p1' }, requires_capability: false },
      { grant_id: 'g3', inverted: false, actions: ['execute'], resource: { kind: 'system_operation', id: 'build' }, requires_capability: true },
      { grant_id: 'g4', inverted: false, actions: ['read'], resource: { kind: 'database', id: '*' }, requires_capability: false, expires_at: 10 },
      { grant_id: 'g5', inverted: false, actions: ['admin'], resource: { kind: 'unknown_kind', id: '*' }, requires_capability: false },
    ],
    { now: 100 },
  );
  assert.equal(rules.length, 4);
  assert.deepEqual(rules[0], { action: ['read', 'update'], subject: 'file', inverted: false, conditions: { id: { $regex: '^docs/' }, project: 'p1' } });
  assert.ok(rules.slice(1).every((r) => r.inverted));
  assert.equal(rules.find((r) => r.subject === 'system_operation').reason, 'requires_core_check');
  assert.equal(rules.find((r) => r.subject === 'database').reason, 'grant_expired');
});
