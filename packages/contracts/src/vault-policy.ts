/**
 * Vault isolation, independent authentication, and encrypted storage policy contracts.
 * Refs #369, #370, #371 (Epic #366).
 */

export type PolicyDecision = {
  allowed: boolean;
  reason: string;
};

// --- #369: Process / Origin Isolation ---

export interface VaultOriginPolicyInput {
  requestOrigin: string;
  vaultOrigin: string;
  homeOrigin: string;
  cookieSameSite: string;
  cookieHttpOnly: boolean;
  fileModeOctal?: number;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

export function buildVaultCspHeader(): string {
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join("; ");
}

export function evaluateVaultOriginPolicy(input: VaultOriginPolicyInput): PolicyDecision {
  if (!input.requestOrigin || !input.vaultOrigin || !input.homeOrigin) {
    return { allowed: false, reason: "missing-origin" };
  }
  if (input.vaultOrigin === input.homeOrigin) {
    return { allowed: false, reason: "origin-not-isolated-from-home" };
  }
  let parsed: URL;
  try {
    parsed = new URL(input.requestOrigin);
  } catch {
    return { allowed: false, reason: "invalid-request-origin" };
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname)) {
    return { allowed: false, reason: "non-loopback-origin-denied" };
  }
  if (input.requestOrigin !== input.vaultOrigin) {
    return { allowed: false, reason: "origin-mismatch" };
  }
  if (input.cookieSameSite !== "Strict" || !input.cookieHttpOnly) {
    return { allowed: false, reason: "insecure-cookie-policy" };
  }
  if (input.fileModeOctal !== undefined && (input.fileModeOctal & 0o077) !== 0) {
    return { allowed: false, reason: "file-permissions-too-open" };
  }
  return { allowed: true, reason: "ok" };
}

// --- #370: Independent Auth & Security Agent Authorization ---

export type VaultOperation = "status" | "unlock" | "lock" | "list" | "add" | "reveal" | "revoke" | "rotate";

export interface VaultAuthGateInput {
  securityAgentRunning: boolean;
  homeAuthenticated: boolean;
  vaultPassphraseVerified: boolean;
  mfaRequired: boolean;
  mfaVerified: boolean;
  reauthVerified: boolean;
  principalMatch: boolean;
  deviceMatch: boolean;
  nowEpochSec: number;
  expiresAtEpochSec: number;
  failedAttempts: number;
  maxAttempts: number;
  operation: VaultOperation;
}

const REAUTH_OPERATIONS = new Set<VaultOperation>(["reveal", "rotate"]);

export function evaluateVaultAuthGate(input: VaultAuthGateInput): PolicyDecision {
  if (!input.securityAgentRunning) {
    return { allowed: false, reason: "security-agent-stopped" };
  }
  if (input.failedAttempts >= input.maxAttempts) {
    return { allowed: false, reason: "attempt-limit-exceeded" };
  }
  if (!input.homeAuthenticated) {
    return { allowed: false, reason: "home-auth-required" };
  }
  if (!input.vaultPassphraseVerified) {
    return { allowed: false, reason: "vault-passphrase-required" };
  }
  if (input.mfaRequired && !input.mfaVerified) {
    return { allowed: false, reason: "mfa-required" };
  }
  if (!input.principalMatch || !input.deviceMatch) {
    return { allowed: false, reason: "principal-or-device-mismatch" };
  }
  if (input.nowEpochSec >= input.expiresAtEpochSec) {
    return { allowed: false, reason: "session-expired" };
  }
  if (REAUTH_OPERATIONS.has(input.operation) && !input.reauthVerified) {
    return { allowed: false, reason: "reauth-required" };
  }
  return { allowed: true, reason: "ok" };
}

// --- #371: Encrypted Storage & Item Management ---

export const VAULT_ITEM_CATEGORIES = [
  "password",
  "api_key",
  "service_credential",
  "note",
  "recovery_code",
  "license",
] as const;

export type VaultItemCategory = (typeof VAULT_ITEM_CATEGORIES)[number];

export interface VaultItemDraft {
  name: string;
  category: string;
  value: string;
}

export function validateVaultItemInput(draft: VaultItemDraft): PolicyDecision {
  if (!draft.name || draft.name.trim().length === 0 || draft.name.length > 128) {
    return { allowed: false, reason: "invalid-item-name" };
  }
  if (!(VAULT_ITEM_CATEGORIES as readonly string[]).includes(draft.category)) {
    return { allowed: false, reason: "unsupported-item-category" };
  }
  if (!draft.value || draft.value.length === 0 || draft.value.length > 65536) {
    return { allowed: false, reason: "invalid-item-value" };
  }
  return { allowed: true, reason: "ok" };
}

export interface StorageWriteSafetyInput {
  lockAcquired: boolean;
  storeCorrupted: boolean;
  diskSpaceSufficient: boolean;
}

export function evaluateStorageWriteSafety(input: StorageWriteSafetyInput): PolicyDecision {
  if (input.storeCorrupted) {
    return { allowed: false, reason: "vault-store-corrupted" };
  }
  if (!input.lockAcquired) {
    return { allowed: false, reason: "vault-busy" };
  }
  if (!input.diskSpaceSufficient) {
    return { allowed: false, reason: "insufficient-disk-space" };
  }
  return { allowed: true, reason: "ok" };
}
