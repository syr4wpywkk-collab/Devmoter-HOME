/**
 * Confirmation Gate Spike (Issue #177)
 *
 * NOTE: This is a standalone design/verification spike.
 * It is NOT wired into modules/fast/server.mjs or any production route.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

const SENSITIVE_KEY_RE = /token|secret|password|api[-_]?key|authorization|credential|cookie/i;
const SENSITIVE_VALUE_RE = /^(Bearer\s+\S+|sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,})$/;

const EXTERNAL_OR_DESTRUCTIVE_ACTIONS = new Set([
  'git_push',
  'create_pr',
  'external_api_post',
  'delete_file',
  'delete_resource',
  'send_message',
]);

const LOCAL_WRITE_ACTIONS = new Set([
  'write_file',
  'edit_file',
  'create_branch',
]);

/**
 * Recursively redact sensitive fields and token-like string values.
 * @param {unknown} value
 * @returns {unknown}
 */
export function redactSecrets(value) {
  if (typeof value === 'string') {
    return SENSITIVE_VALUE_RE.test(value.trim()) ? '[REDACTED]' : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSecrets(item));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactSecrets(v);
      }
    }
    return out;
  }
  return value;
}

/**
 * Classify risk level for an action.
 * @param {string} action
 * @returns {'read_only' | 'local_write' | 'external_write'}
 */
export function classifyRisk(action) {
  if (EXTERNAL_OR_DESTRUCTIVE_ACTIONS.has(action)) {
    return 'external_write';
  }
  if (LOCAL_WRITE_ACTIONS.has(action)) {
    return 'local_write';
  }
  return 'read_only';
}

function hashPayload(payload) {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function hashToken(token) {
  return createHash('sha256').update(String(token)).digest();
}

/**
 * Create an in-memory confirmation gate for execution preview & explicit approval.
 * @param {{ ttlMs?: number, now?: () => number }} [options]
 */
export function createConfirmationGate(options = {}) {
  const ttlMs = typeof options.ttlMs === 'number' && options.ttlMs > 0 ? options.ttlMs : 5 * 60 * 1000;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const store = new Map();

  function requestPreview({ actorId, action, target = '', params = {} }) {
    if (!actorId || typeof actorId !== 'string') {
      throw new Error('actorId is required');
    }
    if (!action || typeof action !== 'string') {
      throw new Error('action is required');
    }

    const riskLevel = classifyRisk(action);
    const requiresConfirmation = riskLevel === 'external_write';
    const redactedParams = redactSecrets(params);
    const preview = {
      action,
      target,
      params: redactedParams,
      riskLevel,
      summary: `${action} on ${target || '(none)'}`,
    };

    if (!requiresConfirmation) {
      return {
        confirmationId: null,
        token: null,
        riskLevel,
        requiresConfirmation: false,
        expiresAt: null,
        preview,
      };
    }

    const confirmationId = randomUUID();
    const token = randomBytes(24).toString('hex');
    const expiresAt = now() + ttlMs;
    const actionHash = hashPayload({ actorId, action, target, params });

    store.set(confirmationId, {
      confirmationId,
      tokenHash: hashToken(token),
      actorId,
      actionHash,
      riskLevel,
      expiresAt,
      used: false,
      rejected: false,
    });

    return {
      confirmationId,
      token,
      riskLevel,
      requiresConfirmation: true,
      expiresAt,
      preview,
    };
  }

  function reject({ confirmationId, actorId }) {
    const record = store.get(confirmationId);
    if (!record) {
      return { ok: false, reason: 'not_found' };
    }
    if (record.actorId !== actorId) {
      return { ok: false, reason: 'actor_mismatch' };
    }
    record.rejected = true;
    return { ok: true, reason: 'rejected' };
  }

  function verifyAndConsume({ confirmationId, token, actorId, action, target = '', params = {} }) {
    const record = store.get(confirmationId);
    if (!record) {
      return { allowed: false, reason: 'not_found' };
    }
    if (record.rejected) {
      return { allowed: false, reason: 'rejected' };
    }
    if (record.used) {
      return { allowed: false, reason: 'already_used' };
    }
    if (now() > record.expiresAt) {
      return { allowed: false, reason: 'expired' };
    }
    if (record.actorId !== actorId) {
      return { allowed: false, reason: 'actor_mismatch' };
    }
    if (!token || typeof token !== 'string') {
      return { allowed: false, reason: 'invalid_token' };
    }

    const candidateHash = hashToken(token);
    if (candidateHash.length !== record.tokenHash.length || !timingSafeEqual(candidateHash, record.tokenHash)) {
      return { allowed: false, reason: 'invalid_token' };
    }

    const expectedActionHash = hashPayload({ actorId, action, target, params });
    if (expectedActionHash !== record.actionHash) {
      return { allowed: false, reason: 'payload_mismatch' };
    }

    record.used = true;
    return {
      allowed: true,
      confirmationId,
      riskLevel: record.riskLevel,
    };
  }

  return {
    requestPreview,
    reject,
    verifyAndConsume,
  };
}
