import test from "node:test";
import assert from "node:assert/strict";

import { DevMoterClient, DevMoterError, sdkInternals } from "../sdk/index.mjs";
import { errorMessage } from "../server/error-message.mjs";
import { redactSecretsInText } from "../server/secret-redaction.mjs";

test("SDK rejects credentialed base URLs before any request can be constructed", () => {
  assert.throws(
    () => new DevMoterClient({ baseUrl: "https://user:password@devmoter.example.test" }),
    /Do not embed DevMoter credentials in the URL/
  );
  assert.throws(
    () => sdkInternals.normalizeBaseUrl("https://user:password@devmoter.example.test"),
    /Do not embed DevMoter credentials in the URL/
  );
});

test("SDK HTTP errors redact configured credentials and provider token shapes", async () => {
  const password = "correct-horse-sdk-secret";
  const encodedBasic = Buffer.from(`devmoter:${password}`, "utf8").toString("base64");
  const openAiKey = "sk-proj-abcdefghijklmnopqrstuvwxyz123456";
  const githubToken = "ghp_abcdefghijklmnopqrstuvwxyz012345";
  const payload = {
    error: `upstream rejected Authorization: Bearer ${openAiKey}; password=${password}; github ${githubToken}\nserver-side stack frame`,
    code: "provider_error",
    detail: {
      password,
      nested: {
        apiKey: openAiKey,
        authorization: `Basic ${encodedBasic}`,
        callback: `https://user:${password}@upstream.example.test/token`
      }
    }
  };
  const client = new DevMoterClient({
    baseUrl: "http://127.0.0.1:8787",
    username: "devmoter",
    password,
    fetchImpl: async () => ({
      ok: false,
      status: 502,
      text: async () => JSON.stringify(payload)
    })
  });

  await assert.rejects(
    () => client.health(),
    error => {
      assert.ok(error instanceof DevMoterError);
      const serialized = JSON.stringify({ message: error.message, code: error.code, data: error.data });
      for (const sensitive of [password, encodedBasic, openAiKey, githubToken, "server-side stack frame"]) {
        assert.equal(serialized.includes(sensitive), false, `SDK error exposed ${sensitive}`);
      }
      assert.equal(error.status, 502);
      assert.equal(error.code, "provider_error");
      assert.equal(error.message.includes("\n"), false);
      assert.match(error.message, /\[REDACTED\]/);
      assert.equal(error.data.detail.password, "[REDACTED]");
      assert.equal(error.data.detail.nested.apiKey, "[REDACTED]");
      assert.equal(error.data.detail.nested.authorization, "[REDACTED]");
      return true;
    }
  );
});

test("SDK network failures do not carry credential material from fetch errors", async () => {
  const password = "network-sdk-password";
  const encodedBasic = Buffer.from(`devmoter:${password}`, "utf8").toString("base64");
  const client = new DevMoterClient({
    baseUrl: "http://127.0.0.1:8787",
    username: "devmoter",
    password,
    fetchImpl: async () => {
      throw new Error(`connect failed using ${password} authorization=Basic ${encodedBasic}`);
    }
  });

  await assert.rejects(
    () => client.health(),
    error => {
      const serialized = JSON.stringify({ message: error.message, data: error.data });
      assert.equal(serialized.includes(password), false);
      assert.equal(serialized.includes(encodedBasic), false);
      assert.equal(error.code, "network_error");
      assert.match(error.message, /\[REDACTED\]/);
      return true;
    }
  );
});

test("public API error helper emits one bounded line with common credential shapes removed", () => {
  const openAiKey = "sk-proj-abcdefghijklmnopqrstuvwxyz123456";
  const raw = `backend said authorization: Bearer ${openAiKey}\nstack trace details${"x".repeat(700)}`;
  const publicMessage = errorMessage(new Error(raw));
  assert.equal(publicMessage.includes(openAiKey), false);
  assert.equal(publicMessage.includes("\n"), false);
  assert.equal(publicMessage.includes("stack trace details"), false);
  assert.ok(publicMessage.length <= 500);
  assert.match(publicMessage, /\[REDACTED\]/);

  assert.equal(errorMessage({ message: "objects are not public errors" }, "fallback"), "fallback");
});

test("exact deployment secrets remain redacted in public error text", () => {
  const password = "deployment-auth-password";
  const encodedBasic = Buffer.from(`devmoter:${password}`, "utf8").toString("base64");
  const text = redactSecretsInText(`password ${password} authorization Basic ${encodedBasic}`, [password, `Basic ${encodedBasic}`, encodedBasic]);
  assert.equal(text.includes(password), false);
  assert.equal(text.includes(encodedBasic), false);
  assert.match(text, /\[REDACTED\]/);
});
