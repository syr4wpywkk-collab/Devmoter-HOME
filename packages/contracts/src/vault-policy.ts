export type VaultCategory =
  | "password"
  | "api_key"
  | "service_credential"
  | "secure_note"
  | "recovery_code"
  | "license_key";

export interface VaultAiMetadata {
  readonly id: string;
  readonly name: string;
  readonly serviceName: string;
  readonly category: VaultCategory;
  readonly exists: boolean;
}

export interface VaultEntryInternal {
  readonly id: string;
  readonly name: string;
  readonly serviceName: string;
  readonly category: VaultCategory;
  readonly username?: string;
  readonly email?: string;
  readonly secret?: string;
  readonly body?: string;
  readonly aiReadable?: boolean;
}

export interface VaultAiAccessRequest {
  readonly action: "read_metadata" | "read_secret" | "write" | "unlock";
  readonly entryAiReadable: boolean;
  readonly externalAiTransmission?: boolean;
  readonly externalAiExplicitlyPermitted?: boolean;
}

export interface VaultAiAccessDecision {
  readonly allowed: boolean;
  readonly reason: string;
}

/**
 * Default-deny AI access policy for DevMoter Vault (#366, #367).
 * Only explicitly permitted metadata reads are allowed; secrets, writes,
 * unlocks, and unpermitted external AI transmissions are rejected.
 */
export function evaluateVaultAiAccess(
  request: VaultAiAccessRequest
): VaultAiAccessDecision {
  if (request.action !== "read_metadata") {
    return {
      allowed: false,
      reason: `action '${request.action}' is forbidden for AI principals`,
    };
  }
  if (!request.entryAiReadable) {
    return {
      allowed: false,
      reason: "entry is not explicitly permitted for AI metadata read",
    };
  }
  if (
    request.externalAiTransmission &&
    !request.externalAiExplicitlyPermitted
  ) {
    return {
      allowed: false,
      reason: "external AI transmission requires separate explicit permission",
    };
  }
  return {
    allowed: true,
    reason: "explicitly permitted metadata-only read",
  };
}

/**
 * Strips all sensitive fields and returns only AI-safe metadata.
 */
export function toVaultAiMetadata(
  entry: VaultEntryInternal
): VaultAiMetadata | null {
  if (!entry.aiReadable) {
    return null;
  }
  return {
    id: entry.id,
    name: entry.name,
    serviceName: entry.serviceName,
    category: entry.category,
    exists: true,
  };
}

export const VAULT_CRYPTO_POLICY = {
  supportedFormatVersions: [1] as const,
  aeadAlgorithm: "xchacha20-poly1305" as const,
  nonceBytes: 24,
  saltBytes: 16,
  minPassphraseLength: 12,
  kdf: {
    algorithm: "argon2id" as const,
    minMemoryCostKiB: 19_456,
    maxMemoryCostKiB: 262_144,
    minTimeCost: 2,
    maxTimeCost: 10,
    minParallelism: 1,
    maxParallelism: 4,
  },
} as const;

export interface Argon2idParams {
  readonly memoryCostKiB: number;
  readonly timeCost: number;
  readonly parallelism: number;
}

export function validateKdfParams(params: Argon2idParams): {
  valid: boolean;
  reason?: string;
} {
  const { kdf } = VAULT_CRYPTO_POLICY;
  if (
    !Number.isInteger(params.memoryCostKiB) ||
    params.memoryCostKiB < kdf.minMemoryCostKiB ||
    params.memoryCostKiB > kdf.maxMemoryCostKiB
  ) {
    return {
      valid: false,
      reason: `memoryCostKiB must be between ${kdf.minMemoryCostKiB} and ${kdf.maxMemoryCostKiB}`,
    };
  }
  if (
    !Number.isInteger(params.timeCost) ||
    params.timeCost < kdf.minTimeCost ||
    params.timeCost > kdf.maxTimeCost
  ) {
    return {
      valid: false,
      reason: `timeCost must be between ${kdf.minTimeCost} and ${kdf.maxTimeCost}`,
    };
  }
  if (
    !Number.isInteger(params.parallelism) ||
    params.parallelism < kdf.minParallelism ||
    params.parallelism > kdf.maxParallelism
  ) {
    return {
      valid: false,
      reason: `parallelism must be between ${kdf.minParallelism} and ${kdf.maxParallelism}`,
    };
  }
  return { valid: true };
}

export interface VaultEnvelopeHeader {
  readonly formatVersion: number;
  readonly aead: string;
  readonly keyGeneration: number;
  readonly nonceBytes: number;
}

export function validateVaultEnvelopeHeader(header: VaultEnvelopeHeader): {
  valid: boolean;
  reason?: string;
} {
  if (
    !VAULT_CRYPTO_POLICY.supportedFormatVersions.includes(
      header.formatVersion as 1
    )
  ) {
    return {
      valid: false,
      reason: `unsupported formatVersion: ${header.formatVersion}`,
    };
  }
  if (header.aead !== VAULT_CRYPTO_POLICY.aeadAlgorithm) {
    return {
      valid: false,
      reason: `unsupported AEAD algorithm: ${header.aead}`,
    };
  }
  if (!Number.isInteger(header.keyGeneration) || header.keyGeneration < 1) {
    return {
      valid: false,
      reason: "keyGeneration must be a positive integer",
    };
  }
  if (header.nonceBytes !== VAULT_CRYPTO_POLICY.nonceBytes) {
    return {
      valid: false,
      reason: `nonceBytes must be ${VAULT_CRYPTO_POLICY.nonceBytes}`,
    };
  }
  return { valid: true };
}
