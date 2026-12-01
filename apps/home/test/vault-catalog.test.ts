import assert from "node:assert/strict";
import test from "node:test";
import type { HomeVaultSecret } from "@devmoter/contracts";
import {
  buildVaultDeepLink,
  listVaultCatalog,
  MAX_CATALOG_RESULTS,
  revokeCatalogGrant,
  searchVaultCatalog,
  type VaultCatalogStore
} from "../server/vault-catalog.ts";

function makeSecret(id: string, name: string, overrides: Partial<HomeVaultSecret> = {}): HomeVaultSecret {
  return {
    id,
    name,
    category: "ai_api_key",
    createdAt: "2026-12-01T00:00:00Z",
    expiresAt: "",
    lastReadAt: "",
    revokedAt: "",
    reads: 0,
    mine: true,
    expired: false,
    expiringSoon: false,
    ...overrides
  };
}

function makeStore(): VaultCatalogStore {
  return {
    secrets: [
      makeSecret("sec-1", "OpenAI Main"),
      makeSecret("sec-2", "Anthropic Work"),
      makeSecret("sec-3", "Private Bank Key"),
      makeSecret("sec-4", "Revoked Key", { revokedAt: "2026-12-01T01:00:00Z" }),
      makeSecret("sec-5", "Expired Key", { expired: true })
    ],
    grants: [
      {
        secretId: "sec-1",
        opaqueRef: "ref-openai-1",
        service: "openai",
        allowedForLocalAi: true,
        allowedForExternalAi: true
      },
      {
        secretId: "sec-2",
        opaqueRef: "ref-anthropic-2",
        service: "anthropic",
        allowedForLocalAi: true,
        allowedForExternalAi: false
      },
      {
        secretId: "sec-4",
        opaqueRef: "ref-revoked-4",
        service: "openai",
        allowedForLocalAi: true,
        allowedForExternalAi: true
      },
      {
        secretId: "sec-5",
        opaqueRef: "ref-expired-5",
        service: "openai",
        allowedForLocalAi: true,
        allowedForExternalAi: true
      }
    ],
    auditLog: []
  };
}

test("default-deny: ungranted, revoked, and expired secrets are omitted from AI catalog", () => {
  const store = makeStore();
  const local = listVaultCatalog(store, "local_ai");
  assert.deepEqual(local.entries, [
    { opaqueRef: "ref-openai-1", name: "OpenAI Main", service: "openai", category: "ai_api_key", exists: true },
    { opaqueRef: "ref-anthropic-2", name: "Anthropic Work", service: "anthropic", category: "ai_api_key", exists: true }
  ]);
  assert.equal(local.truncated, false);
});

test("external AI requires separate allowedForExternalAi permission", () => {
  const store = makeStore();
  const external = listVaultCatalog(store, "external_ai");
  assert.deepEqual(external.entries, [
    { opaqueRef: "ref-openai-1", name: "OpenAI Main", service: "openai", category: "ai_api_key", exists: true }
  ]);
});

test("searchVaultCatalog hides non-permitted items and records audit event", () => {
  const store = makeStore();
  const hidden = searchVaultCatalog(store, "local_ai", "Bank");
  assert.equal(hidden.entries.length, 0);
  assert.equal(store.auditLog.length, 1);
  assert.equal(store.auditLog[0]?.action, "catalog_search");
  assert.equal(store.auditLog[0]?.resultCount, 0);

  const found = searchVaultCatalog(store, "local_ai", "anthropic");
  assert.equal(found.entries.length, 1);
  assert.equal(found.entries[0]?.opaqueRef, "ref-anthropic-2");
});

test("revokeCatalogGrant immediately removes item from catalog and logs audit", () => {
  const store = makeStore();
  assert.equal(revokeCatalogGrant(store, "ref-openai-1"), true);
  assert.equal(revokeCatalogGrant(store, "ref-openai-1"), false);
  const res = listVaultCatalog(store, "external_ai");
  assert.equal(res.entries.length, 0);
  assert.equal(store.auditLog.at(-1)?.action, "catalog_grant_revoked");
});

test("enumeration limit caps results at MAX_CATALOG_RESULTS", () => {
  const secrets = Array.from({ length: MAX_CATALOG_RESULTS + 5 }, (_, i) => makeSecret(`s-${i}`, `Key ${i}`));
  const grants = secrets.map((s, i) => ({
    secretId: s.id,
    opaqueRef: `ref-${i}`,
    service: "openai",
    allowedForLocalAi: true,
    allowedForExternalAi: false
  }));
  const res = listVaultCatalog({ secrets, grants, auditLog: [] }, "local_ai");
  assert.equal(res.entries.length, MAX_CATALOG_RESULTS);
  assert.equal(res.truncated, true);
});

test("buildVaultDeepLink builds safe opaque link and rejects invalid refs", () => {
  assert.equal(buildVaultDeepLink("ref-openai-1"), "#vault?ref=ref-openai-1");
  assert.throws(() => buildVaultDeepLink(""), /invalid-opaque-ref/);
  assert.throws(() => buildVaultDeepLink("bad ref"), /invalid-opaque-ref/);
});
