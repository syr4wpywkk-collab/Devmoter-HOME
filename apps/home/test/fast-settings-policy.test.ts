import test from "node:test";
import assert from "node:assert/strict";
import {
  containsRawSecretField,
  evaluateSettingsMutationPolicy,
  maskSecretHint,
  sanitizeProviderMetadata,
} from "../server/fast-settings-policy.ts";

test("fast-settings-policy: masks secret hints and never exposes raw values", () => {
  assert.equal(maskSecretHint("sk-proj-1234567890abcd"), "****abcd");
  assert.equal(maskSecretHint("abc"), "****");
  assert.equal(maskSecretHint(null), null);
});

test("fast-settings-policy: rejects payloads containing raw secret fields", () => {
  assert.equal(containsRawSecretField({ providerId: "openai", apiKey: "sk-1234" }), true);
  assert.equal(containsRawSecretField({ providerId: "openai", token: "tok" }), true);
  assert.equal(containsRawSecretField({ providerId: "openai", configured: true }), false);

  assert.throws(
    () => sanitizeProviderMetadata({ providerId: "openai", apiKey: "sk-secret" }),
    /raw_secret_field_forbidden/,
  );
});

test("fast-settings-policy: handles unconfigured, configured, and reauth_required states", () => {
  const unconfigured = sanitizeProviderMetadata({ providerId: "codex", configured: false });
  assert.equal(unconfigured.state, "unconfigured");
  assert.equal(unconfigured.maskedHint, null);

  const configured = sanitizeProviderMetadata({
    providerId: "codex",
    label: "Codex",
    configured: true,
    maskedHint: "12345678",
    selectedModel: "gpt-5-codex",
  });
  assert.equal(configured.state, "configured");
  assert.equal(configured.maskedHint, "****5678");
  assert.equal(configured.selectedModel, "gpt-5-codex");

  const reauth = sanitizeProviderMetadata({
    providerId: "codex",
    configured: true,
    reauthRequired: true,
  });
  assert.equal(reauth.state, "reauth_required");
});

test("fast-settings-policy: fails closed on auth, origin, permission, and service availability", () => {
  assert.deepEqual(
    evaluateSettingsMutationPolicy({
      authenticated: true,
      hasPermission: true,
      sameOrigin: false,
      serviceAvailable: true,
    }),
    { allowed: false, status: 403, reason: "origin_mismatch" },
  );

  assert.deepEqual(
    evaluateSettingsMutationPolicy({
      authenticated: false,
      hasPermission: true,
      sameOrigin: true,
      serviceAvailable: true,
    }),
    { allowed: false, status: 401, reason: "unauthenticated" },
  );

  assert.deepEqual(
    evaluateSettingsMutationPolicy({
      authenticated: true,
      hasPermission: true,
      sameOrigin: true,
      serviceAvailable: true,
      reauthRequired: true,
    }),
    { allowed: false, status: 401, reason: "reauth_required" },
  );

  assert.deepEqual(
    evaluateSettingsMutationPolicy({
      authenticated: true,
      hasPermission: false,
      sameOrigin: true,
      serviceAvailable: true,
    }),
    { allowed: false, status: 403, reason: "forbidden" },
  );

  assert.deepEqual(
    evaluateSettingsMutationPolicy({
      authenticated: true,
      hasPermission: true,
      sameOrigin: true,
      serviceAvailable: false,
    }),
    { allowed: false, status: 503, reason: "service_unavailable" },
  );

  assert.deepEqual(
    evaluateSettingsMutationPolicy({
      authenticated: true,
      hasPermission: true,
      sameOrigin: true,
      serviceAvailable: true,
    }),
    { allowed: true },
  );
});
