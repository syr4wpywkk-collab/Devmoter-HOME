import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computePayloadHash,
  SingleUseApprovalStore,
  verifyMeetingConsent,
  authorizeGraphOperation,
} from './policy.mjs';

test('SingleUseApprovalStore: 正常な単回承認は通過し、2回目の再利用は拒否される', () => {
  const store = new SingleUseApprovalStore();
  const payload = { to: 'alice@example.com', subject: 'Hello' };
  const approval = {
    approvalId: 'appr-001',
    boundActionType: 'mail.send',
    boundTarget: 'graph:me/sendMail',
    boundPayloadHash: computePayloadHash(payload),
    expiresAtMs: 2000,
  };

  const first = store.verifyAndConsume({
    approval,
    actionType: 'mail.send',
    target: 'graph:me/sendMail',
    payload,
    nowMs: 1000,
  });
  assert.equal(first.allowed, true);

  const second = store.verifyAndConsume({
    approval,
    actionType: 'mail.send',
    target: 'graph:me/sendMail',
    payload,
    nowMs: 1100,
  });
  assert.equal(second.allowed, false);
  assert.equal(second.reason, 'approval_already_used');
});

test('SingleUseApprovalStore: 期限切れ・パラメータ改ざん・対象不一致は拒否される', () => {
  const store = new SingleUseApprovalStore();
  const payload = { to: 'alice@example.com' };
  const approval = {
    approvalId: 'appr-002',
    boundActionType: 'mail.send',
    boundTarget: 'graph:me/sendMail',
    boundPayloadHash: computePayloadHash(payload),
    expiresAtMs: 2000,
  };

  const expired = store.verifyAndConsume({
    approval,
    actionType: 'mail.send',
    target: 'graph:me/sendMail',
    payload,
    nowMs: 2500,
  });
  assert.equal(expired.allowed, false);
  assert.equal(expired.reason, 'approval_expired');

  const tampered = store.verifyAndConsume({
    approval,
    actionType: 'mail.send',
    target: 'graph:me/sendMail',
    payload: { to: 'attacker@example.com' },
    nowMs: 1500,
  });
  assert.equal(tampered.allowed, false);
  assert.equal(tampered.reason, 'approval_payload_mismatch');
});

test('verifyMeetingConsent: 全員同意なら許可、未同意または撤回済みが含まれると拒否される', () => {
  const participants = ['u1', 'u2'];
  const validRecords = [
    { participantId: 'u1', purpose: 'transcription', granted: true, revokedAt: null },
    { participantId: 'u2', purpose: 'transcription', granted: true, revokedAt: null },
  ];
  assert.equal(
    verifyMeetingConsent({ purpose: 'transcription', participants, consentRecords: validRecords }).allowed,
    true
  );

  const revokedRecords = [
    { participantId: 'u1', purpose: 'transcription', granted: true, revokedAt: null },
    { participantId: 'u2', purpose: 'transcription', granted: true, revokedAt: 1700000000 },
  ];
  const revokedResult = verifyMeetingConsent({
    purpose: 'transcription',
    participants,
    consentRecords: revokedRecords,
  });
  assert.equal(revokedResult.allowed, false);
  assert.equal(revokedResult.reason, 'consent_missing_or_revoked');
  assert.deepEqual(revokedResult.missingParticipants, ['u2']);
});

test('authorizeGraphOperation: 最小スコープ一致で許可、不足または未定義操作は拒否される', () => {
  const ok = authorizeGraphOperation({
    operation: 'mail.read',
    grantedScopes: ['User.Read', 'Mail.Read'],
  });
  assert.equal(ok.allowed, true);
  assert.equal(ok.requiredScope, 'Mail.Read');

  const insufficient = authorizeGraphOperation({
    operation: 'mail.send',
    grantedScopes: ['Mail.Read'],
  });
  assert.equal(insufficient.allowed, false);
  assert.equal(insufficient.reason, 'insufficient_scope');

  const unknown = authorizeGraphOperation({
    operation: 'directory.delete_all',
    grantedScopes: ['Directory.ReadWrite.All'],
  });
  assert.equal(unknown.allowed, false);
  assert.equal(unknown.reason, 'unknown_operation');
});
