/**
 * Phase 4 共通ポリシー基盤（設計検証用参照実装）
 *
 * 注意: 本コードは Phase 4 の設計検証および単体テスト用の参照実装であり、
 * そのまま本番の認可境界として使えるものではない。
 * 本番適用時は、永続ストレージ・暗号学的署名検証・監査ログ基盤と統合すること。
 */

import { createHash } from 'node:crypto';

/**
 * 安定したパラメータハッシュを生成する。
 * @param {unknown} payload
 * @returns {string}
 */
export function computePayloadHash(payload) {
  const normalized = JSON.stringify(payload ?? null);
  return createHash('sha256').update(normalized).digest('hex');
}

/**
 * 単回承認（Single-Use Approval）を管理・検証するインメモリストア。
 */
export class SingleUseApprovalStore {
  #consumedIds = new Set();

  /**
   * 承認トークンを検証し、有効であれば消費（使用済み登録）する。
   * @param {object} params
   * @param {object} params.approval
   * @param {string} params.actionType
   * @param {string} params.target
   * @param {unknown} params.payload
   * @param {number} [params.nowMs]
   * @returns {{ allowed: boolean, reason?: string }}
   */
  verifyAndConsume({ approval, actionType, target, payload, nowMs = Date.now() }) {
    if (!approval || typeof approval !== 'object') {
      return { allowed: false, reason: 'approval_missing' };
    }
    const { approvalId, boundActionType, boundTarget, boundPayloadHash, expiresAtMs } = approval;

    if (!approvalId || typeof approvalId !== 'string') {
      return { allowed: false, reason: 'approval_id_invalid' };
    }
    if (this.#consumedIds.has(approvalId)) {
      return { allowed: false, reason: 'approval_already_used' };
    }
    if (typeof expiresAtMs !== 'number' || nowMs > expiresAtMs) {
      return { allowed: false, reason: 'approval_expired' };
    }
    if (boundActionType !== actionType || boundTarget !== target) {
      return { allowed: false, reason: 'approval_binding_mismatch' };
    }
    const actualHash = computePayloadHash(payload);
    if (boundPayloadHash !== actualHash) {
      return { allowed: false, reason: 'approval_payload_mismatch' };
    }

    this.#consumedIds.add(approvalId);
    return { allowed: true };
  }
}

/**
 * 議事録・文字起こしの目的別・参加者別同意を検証する（Fail-Closed）。
 * @param {object} params
 * @param {string} params.purpose - 'transcription' | 'summarization' | 'local_storage' | 'external_share'
 * @param {string[]} params.participants - 対象参加者ID一覧
 * @param {Array<{ participantId: string, purpose: string, granted: boolean, revokedAt?: number | null }>} params.consentRecords
 * @returns {{ allowed: boolean, reason?: string, missingParticipants?: string[] }}
 */
export function verifyMeetingConsent({ purpose, participants, consentRecords }) {
  const allowedPurposes = new Set([
    'transcription',
    'summarization',
    'local_storage',
    'external_share',
  ]);

  if (!allowedPurposes.has(purpose)) {
    return { allowed: false, reason: 'unsupported_purpose' };
  }
  if (!Array.isArray(participants) || participants.length === 0) {
    return { allowed: false, reason: 'participants_empty' };
  }
  if (!Array.isArray(consentRecords)) {
    return { allowed: false, reason: 'consent_records_invalid' };
  }

  const missingParticipants = [];
  for (const participantId of participants) {
    const validRecord = consentRecords.find(
      (r) =>
        r &&
        r.participantId === participantId &&
        r.purpose === purpose &&
        r.granted === true &&
        (r.revokedAt === undefined || r.revokedAt === null)
    );
    if (!validRecord) {
      missingParticipants.push(participantId);
    }
  }

  if (missingParticipants.length > 0) {
    return { allowed: false, reason: 'consent_missing_or_revoked', missingParticipants };
  }

  return { allowed: true };
}

/**
 * Microsoft Graph 操作別の最小スコープ定義。
 */
export const GRAPH_OPERATION_SCOPES = Object.freeze({
  'mail.read': 'Mail.Read',
  'mail.send': 'Mail.Send',
  'calendar.read': 'Calendars.Read',
  'calendar.write': 'Calendars.ReadWrite',
  'meeting.transcript.read': 'OnlineMeetingTranscript.Read.All',
  'user.profile.read': 'User.Read',
});

/**
 * Microsoft Graph 操作に対するトークンスコープの最小権限判定を行う（Fail-Closed）。
 * @param {object} params
 * @param {string} params.operation
 * @param {string[]} params.grantedScopes
 * @returns {{ allowed: boolean, requiredScope?: string, reason?: string }}
 */
export function authorizeGraphOperation({ operation, grantedScopes }) {
  const requiredScope = GRAPH_OPERATION_SCOPES[operation];
  if (!requiredScope) {
    return { allowed: false, reason: 'unknown_operation' };
  }
  if (!Array.isArray(grantedScopes)) {
    return { allowed: false, requiredScope, reason: 'invalid_scopes' };
  }
  if (!grantedScopes.includes(requiredScope)) {
    return { allowed: false, requiredScope, reason: 'insufficient_scope' };
  }
  return { allowed: true, requiredScope };
}
