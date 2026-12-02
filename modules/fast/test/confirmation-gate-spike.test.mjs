import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyRisk,
  createConfirmationGate,
  redactSecrets,
} from '../server/confirmation-gate-spike.mjs';

test('redactSecrets masks sensitive keys and token-like values', () => {
  const input = {
    branch: 'issues/r2-t58',
    apiKey: 'sk-1234567890abcdef',
    nested: {
      authorization: 'Bearer secret-jwt-value',
      note: 'ghp_1234567890abcdef',
      safe: 'hello',
    },
  };

  const redacted = redactSecrets(input);
  assert.equal(redacted.branch, 'issues/r2-t58');
  assert.equal(redacted.apiKey, '[REDACTED]');
  assert.equal(redacted.nested.authorization, '[REDACTED]');
  assert.equal(redacted.nested.note, '[REDACTED]');
  assert.equal(redacted.nested.safe, 'hello');
});

test('classifyRisk separates read_only, local_write, and external_write', () => {
  assert.equal(classifyRisk('read_file'), 'read_only');
  assert.equal(classifyRisk('write_file'), 'local_write');
  assert.equal(classifyRisk('git_push'), 'external_write');
  assert.equal(classifyRisk('delete_file'), 'external_write');
});

test('confirmation gate: read_only does not require confirmation', () => {
  const gate = createConfirmationGate();
  const res = gate.requestPreview({
    actorId: 'user-1',
    action: 'read_file',
    target: 'README.md',
  });

  assert.equal(res.requiresConfirmation, false);
  assert.equal(res.confirmationId, null);
  assert.equal(res.token, null);
  assert.equal(res.preview.riskLevel, 'read_only');
});

test('confirmation gate: external_write requires explicit approval and is single-use', () => {
  let currentTime = 1000;
  const gate = createConfirmationGate({ ttlMs: 5000, now: () => currentTime });

  const req = gate.requestPreview({
    actorId: 'user-1',
    action: 'git_push',
    target: 'origin/issues/r2-t58',
    params: { force: false, token: 'ghp_secret123456' },
  });

  assert.equal(req.requiresConfirmation, true);
  assert.ok(req.confirmationId);
  assert.ok(req.token);
  assert.equal(req.preview.params.token, '[REDACTED]');

  const first = gate.verifyAndConsume({
    confirmationId: req.confirmationId,
    token: req.token,
    actorId: 'user-1',
    action: 'git_push',
    target: 'origin/issues/r2-t58',
    params: { force: false, token: 'ghp_secret123456' },
  });
  assert.equal(first.allowed, true);

  const replay = gate.verifyAndConsume({
    confirmationId: req.confirmationId,
    token: req.token,
    actorId: 'user-1',
    action: 'git_push',
    target: 'origin/issues/r2-t58',
    params: { force: false, token: 'ghp_secret123456' },
  });
  assert.equal(replay.allowed, false);
  assert.equal(replay.reason, 'already_used');
});

test('confirmation gate: rejects expired, tampered, wrong-actor, and rejected requests', () => {
  let currentTime = 1000;
  const gate = createConfirmationGate({ ttlMs: 1000, now: () => currentTime });

  const req1 = gate.requestPreview({
    actorId: 'user-1',
    action: 'create_pr',
    target: 'main',
    params: { title: 'Test PR' },
  });

  // Wrong actor
  const wrongActor = gate.verifyAndConsume({
    confirmationId: req1.confirmationId,
    token: req1.token,
    actorId: 'user-2',
    action: 'create_pr',
    target: 'main',
    params: { title: 'Test PR' },
  });
  assert.equal(wrongActor.allowed, false);
  assert.equal(wrongActor.reason, 'actor_mismatch');

  // Tampered payload
  const tampered = gate.verifyAndConsume({
    confirmationId: req1.confirmationId,
    token: req1.token,
    actorId: 'user-1',
    action: 'create_pr',
    target: 'production',
    params: { title: 'Test PR' },
  });
  assert.equal(tampered.allowed, false);
  assert.equal(tampered.reason, 'payload_mismatch');

  // Expired
  currentTime = 3000;
  const expired = gate.verifyAndConsume({
    confirmationId: req1.confirmationId,
    token: req1.token,
    actorId: 'user-1',
    action: 'create_pr',
    target: 'main',
    params: { title: 'Test PR' },
  });
  assert.equal(expired.allowed, false);
  assert.equal(expired.reason, 'expired');

  // Explicit reject
  const req2 = gate.requestPreview({
    actorId: 'user-1',
    action: 'delete_file',
    target: 'important.txt',
  });
  const rej = gate.reject({ confirmationId: req2.confirmationId, actorId: 'user-1' });
  assert.equal(rej.ok, true);

  const afterReject = gate.verifyAndConsume({
    confirmationId: req2.confirmationId,
    token: req2.token,
    actorId: 'user-1',
    action: 'delete_file',
    target: 'important.txt',
  });
  assert.equal(afterReject.allowed, false);
  assert.equal(afterReject.reason, 'rejected');
});
