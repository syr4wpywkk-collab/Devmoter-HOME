import { createHash } from "node:crypto";
import type {
  HomeVaultSecret,
  VaultCatalogAuditEvent,
  VaultCatalogEntry,
  VaultCatalogGrant,
  VaultCatalogSearchResult
} from "@devmoter/contracts";

export const MAX_CATALOG_RESULTS = 20;
export const MAX_CATALOG_QUERY_LENGTH = 64;

export interface VaultCatalogStore {
  secrets: readonly HomeVaultSecret[];
  grants: readonly VaultCatalogGrant[];
  auditLog: VaultCatalogAuditEvent[];
}

function hashQuery(query: string): string {
  return createHash("sha256").update(query).digest("hex").slice(0, 16);
}

function isGrantActive(grant: VaultCatalogGrant, actor: "local_ai" | "external_ai"): boolean {
  if (grant.revokedAt) return false;
  return actor === "external_ai" ? grant.allowedForExternalAi === true : grant.allowedForLocalAi === true;
}

/**
 * Projects only explicitly permitted Vault items into strict AI-safe catalog entries.
 * Default-deny: items without an active grant for the requested actor are omitted
 * without revealing their existence.
 */
export function listVaultCatalog(
  store: VaultCatalogStore,
  actor: "local_ai" | "external_ai",
  limit = MAX_CATALOG_RESULTS
): VaultCatalogSearchResult {
  const cappedLimit = Math.max(1, Math.min(limit, MAX_CATALOG_RESULTS));
  const grantBySecretId = new Map<string, VaultCatalogGrant>();
  for (const grant of store.grants) {
    if (isGrantActive(grant, actor)) {
      grantBySecretId.set(grant.secretId, grant);
    }
  }

  const entries: VaultCatalogEntry[] = [];
  let truncated = false;
  for (const secret of store.secrets) {
    if (secret.revokedAt || secret.expired) continue;
    const grant = grantBySecretId.get(secret.id);
    if (!grant) continue;
    if (entries.length >= cappedLimit) {
      truncated = true;
      break;
    }
    entries.push({
      opaqueRef: grant.opaqueRef,
      name: secret.name,
      service: grant.service,
      category: secret.category,
      exists: true
    });
  }

  return { entries, truncated };
}

/**
 * Searches only permitted catalog entries for the given actor and records an audit event.
 * Non-permitted items are indistinguishable from non-existent items.
 */
export function searchVaultCatalog(
  store: VaultCatalogStore,
  actor: "local_ai" | "external_ai",
  rawQuery: string,
  limit = MAX_CATALOG_RESULTS
): VaultCatalogSearchResult {
  const query = rawQuery.trim().slice(0, MAX_CATALOG_QUERY_LENGTH).toLowerCase();
  const allPermitted = listVaultCatalog(store, actor, MAX_CATALOG_RESULTS);
  const cappedLimit = Math.max(1, Math.min(limit, MAX_CATALOG_RESULTS));

  const matched = query
    ? allPermitted.entries.filter(
        (e) =>
          e.name.toLowerCase().includes(query) ||
          e.service.toLowerCase().includes(query) ||
          e.category.toLowerCase().includes(query)
      )
    : allPermitted.entries;

  const entries = matched.slice(0, cappedLimit);
  const truncated = allPermitted.truncated || matched.length > cappedLimit;

  store.auditLog.push({
    at: new Date().toISOString(),
    action: "catalog_search",
    actor,
    queryHash: hashQuery(query),
    resultCount: entries.length
  });

  return { entries, truncated };
}

/**
 * Revokes an AI catalog grant immediately and records an audit event.
 */
export function revokeCatalogGrant(
  store: VaultCatalogStore,
  opaqueRef: string,
  actor: "local_ai" | "external_ai" = "local_ai"
): boolean {
  const grant = store.grants.find((g) => g.opaqueRef === opaqueRef && !g.revokedAt);
  if (!grant) return false;
  grant.revokedAt = new Date().toISOString();
  store.auditLog.push({
    at: grant.revokedAt,
    action: "catalog_grant_revoked",
    actor,
    resultCount: 0
  });
  return true;
}

/**
 * Builds a safe navigation link to the independent Vault screen using an opaque reference.
 * Never embeds secret values or decryption keys; the Vault screen still requires user re-authentication.
 */
export function buildVaultDeepLink(opaqueRef: string): string {
  const trimmed = opaqueRef.trim();
  if (!trimmed || /[\s/?#]/.test(trimmed)) {
    throw new Error("invalid-opaque-ref");
  }
  return `#vault?ref=${encodeURIComponent(trimmed)}`;
}
