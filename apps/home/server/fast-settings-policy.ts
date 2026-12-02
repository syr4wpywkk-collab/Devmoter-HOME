/**
 * Policy helpers for #326 (FAST settings & provider management integration).
 * Enforces masked-metadata-only secret handling, explicit state transitions,
 * and fail-closed authorization/availability checks.
 */

export type FastProviderState = "unconfigured" | "configured" | "reauth_required";

export interface FastProviderMetadata {
  providerId: string;
  label: string;
  state: FastProviderState;
  configured: boolean;
  maskedHint: string | null;
  selectedModel: string | null;
}

export interface FastSettingsSnapshot {
  status: "ok" | "unconfigured" | "reauth_required" | "service_unavailable";
  providers: FastProviderMetadata[];
  activeProviderId: string | null;
}

const FORBIDDEN_SECRET_KEYS = new Set([
  "apikey",
  "api_key",
  "token",
  "secret",
  "password",
  "privatekey",
  "private_key",
  "recoverykey",
  "recovery_key",
  "credential",
  "authorization",
]);

/**
 * Masks a secret hint so only a safe non-sensitive suffix is exposed.
 * Never returns raw secret material.
 */
export function maskSecretHint(hint: string | null | undefined): string | null {
  if (!hint || typeof hint !== "string") return null;
  const trimmed = hint.trim();
  if (trimmed.length < 4) return "****";
  return `****${trimmed.slice(-4)}`;
}

/**
 * Rejects any payload containing raw secret-like keys.
 */
export function containsRawSecretField(record: Record<string, unknown>): boolean {
  for (const key of Object.keys(record)) {
    if (FORBIDDEN_SECRET_KEYS.has(key.toLowerCase())) {
      return true;
    }
  }
  return false;
}

/**
 * Sanitizes an upstream provider entry into masked metadata only.
 * Throws if raw secret fields are present.
 */
export function sanitizeProviderMetadata(raw: Record<string, unknown>): FastProviderMetadata {
  if (containsRawSecretField(raw)) {
    throw new Error("raw_secret_field_forbidden");
  }
  const providerId = typeof raw.providerId === "string" ? raw.providerId.trim() : "";
  if (!providerId) {
    throw new Error("invalid_provider_id");
  }
  const configured = raw.configured === true;
  const reauthRequired = raw.reauthRequired === true;
  const state: FastProviderState = reauthRequired
    ? "reauth_required"
    : configured
      ? "configured"
      : "unconfigured";

  return {
    providerId,
    label: typeof raw.label === "string" && raw.label.trim() ? raw.label.trim() : providerId,
    state,
    configured,
    maskedHint: configured ? maskSecretHint(typeof raw.maskedHint === "string" ? raw.maskedHint : null) : null,
    selectedModel: typeof raw.selectedModel === "string" && raw.selectedModel.trim() ? raw.selectedModel.trim() : null,
  };
}

/**
 * Evaluates whether a settings mutation is permitted under HOME auth & origin rules.
 */
export function evaluateSettingsMutationPolicy(input: {
  authenticated: boolean;
  hasPermission: boolean;
  sameOrigin: boolean;
  serviceAvailable: boolean;
  reauthRequired?: boolean;
}): { allowed: true } | { allowed: false; status: 401 | 403 | 503; reason: string } {
  if (!input.sameOrigin) {
    return { allowed: false, status: 403, reason: "origin_mismatch" };
  }
  if (!input.authenticated) {
    return { allowed: false, status: 401, reason: "unauthenticated" };
  }
  if (input.reauthRequired) {
    return { allowed: false, status: 401, reason: "reauth_required" };
  }
  if (!input.hasPermission) {
    return { allowed: false, status: 403, reason: "forbidden" };
  }
  if (!input.serviceAvailable) {
    return { allowed: false, status: 503, reason: "service_unavailable" };
  }
  return { allowed: true };
}
