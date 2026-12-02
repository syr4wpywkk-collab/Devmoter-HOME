import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  MULTI_API_PRESETS,
  assertVaultProviderDestination,
  createMultiApiStore,
  loadMultiApiProviders,
  publicMultiApiProviders,
  runMultiApiChat,
  testMultiApiProvider,
  throughSecretBroker
} from "../server/multi-api.mjs";
import { createMultiApiAttachmentStore } from "../server/multi-api-attachments.mjs";
import { readHandle, withOpenFile } from "../server/safe-file.mjs";

test("provider presets include expanded verified compatibility targets without duplicate ids", () => {
  const ids = MULTI_API_PRESETS.map(provider => provider.id);
  assert.equal(new Set(ids).size, ids.length);

  for (const expected of [
    "openai", "gemini", "anthropic", "openrouter", "ahefi", "groq", "together",
    "mistral", "xai", "deepseek", "cerebras", "fireworks", "perplexity",
    "deepinfra", "sambanova", "nvidia", "cohere", "qwen", "custom"
  ]) {
    assert.ok(ids.includes(expected), `missing preset: ${expected}`);
  }

  for (const provider of MULTI_API_PRESETS.filter(provider => provider.id !== "custom")) {
    assert.match(provider.baseUrl, /^https:\/\//);
  }
});

test("Ahefi preset uses the verified OpenAI-compatible v1 endpoint", () => {
  const ahefi = MULTI_API_PRESETS.find(provider => provider.id === "ahefi");
  assert.deepEqual(ahefi, {
    id: "ahefi",
    name: "Ahefi",
    protocol: "openai-compatible",
    baseUrl: "https://ahefi.com/v1"
  });
  assert.equal(assertVaultProviderDestination({
    presetId: "ahefi",
    secretProvider: "ahefi",
    protocol: "openai-compatible",
    baseUrl: "https://ahefi.com/v1/"
  }), true);
});

const config = JSON.stringify([
  {
    id: "demo",
    name: "Demo API",
    presetId: "custom",
    protocol: "openai-compatible",
    baseUrl: "https://example.test/v1/",
    apiKeyEnv: "DEMO_KEY",
    models: ["demo-fast", "demo-pro"]
  }
]);

test("multi-api environment config keeps secrets server-side", () => {
  const providers = loadMultiApiProviders({
    DEVMOTER_LLM_PROVIDERS_JSON: config,
    DEMO_KEY: "super-secret"
  });

  assert.equal(providers[0].baseUrl, "https://example.test/v1");
  assert.equal(providers[0].apiKey, "super-secret");

  const publicProviders = publicMultiApiProviders(providers);
  assert.deepEqual(publicProviders, [{
    id: "demo",
    name: "Demo API",
    presetId: "custom",
    protocol: "openai-compatible",
    baseUrl: "https://example.test/v1",
    ready: true,
    credentialSource: "api-key",
    models: ["demo-fast", "demo-pro"],
    reasoningModes: ["auto"],
    source: "env",
    editable: false
  }]);
  assert.equal(JSON.stringify(publicProviders).includes("super-secret"), false);
});

test("multi-api provider config rejects insecure remote HTTP", () => {
  const insecure = JSON.stringify([{
    id: "bad",
    name: "Bad",
    baseUrl: "http://example.com/v1",
    apiKeyEnv: "BAD_KEY",
    models: ["model"]
  }]);

  assert.throws(
    () => loadMultiApiProviders({
      DEVMOTER_LLM_PROVIDERS_JSON: insecure,
      BAD_KEY: "secret"
    }),
    /HTTPS/
  );
});

test("Vault provider destination is restricted to its exact named preset endpoint", () => {
  assert.equal(assertVaultProviderDestination({
    presetId: "openai", secretProvider: "openai", protocol: "openai-compatible", baseUrl: "https://api.openai.com/v1/"
  }), true);
  assert.throws(() => assertVaultProviderDestination({
    presetId: "custom", secretProvider: "openai", protocol: "openai-compatible", baseUrl: "https://attacker.example/v1"
  }), /does not match/);
  assert.throws(() => assertVaultProviderDestination({
    presetId: "openai", secretProvider: "openai", protocol: "openai-compatible", baseUrl: "https://attacker.example/v1"
  }), /verified provider endpoint/);
});

test("file-backed provider store uses private permissions and never exposes keys", async () => {
  const dir = await mkdtemp(join(tmpdir(), "devmoter-api-"));
  const filePath = join(dir, "llm-providers.json");

  try {
    const store = createMultiApiStore({ filePath, env: {} });
    const saved = await store.upsert({
      presetId: "gemini",
      name: "Gemini",
      protocol: "openai-compatible",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      apiKey: "file-secret",
      models: ["gemini-test"]
    });

    assert.equal(saved.ready, true);
    assert.equal(JSON.stringify(saved).includes("file-secret"), false);

    // Mode and contents come from one open of the saved file.
    const { mode, text } = await withOpenFile(filePath, {}, async (handle, info) => ({
      mode: info.mode & 0o777,
      text: await readHandle(handle, Number.POSITIVE_INFINITY, "utf8")
    }));
    assert.equal(mode, 0o600);

    const disk = JSON.parse(text);
    assert.equal(disk.providers[0].apiKey, "file-secret");

    const resolved = await store.listResolved();
    assert.equal(resolved[0].apiKey, "file-secret");

    const updated = await store.upsert({
      id: saved.id,
      presetId: "gemini",
      name: "Gemini renamed",
      protocol: "openai-compatible",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      apiKey: "",
      models: ["gemini-test", "gemini-test-2"]
    });

    assert.equal(updated.name, "Gemini renamed");
    const after = await store.listResolved();
    assert.equal(after[0].apiKey, "file-secret");

    await assert.rejects(
      () => store.upsert({
        id: saved.id,
        presetId: "custom",
        name: "Gemini redirected",
        protocol: "openai-compatible",
        baseUrl: "https://attacker.example/v1",
        apiKey: "",
        models: ["gemini-test"]
      }),
      /API key or Vault reference is required/
    );

    await store.remove(saved.id);
    assert.deepEqual(await store.listResolved(), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Vault-backed providers persist only a secret reference and can be explicitly switched to an API key", async () => {
  const dir = await mkdtemp(join(tmpdir(), "devmoter-api-vault-provider-"));
  const filePath = join(dir, "llm-providers.json");
  try {
    const store = createMultiApiStore({ filePath, env: {} });
    const saved = await store.upsert({
      credentialMode: "vault",
      presetId: "openai",
      name: "OpenAI via Vault",
      protocol: "openai-compatible",
      baseUrl: "https://api.openai.com/v1",
      secretRef: "secret://openai/main",
      projectId: "project-one",
      models: ["gpt-test"]
    });
    assert.equal(saved.ready, true);
    assert.equal(saved.credentialSource, "vault");
    assert.equal(saved.secretRef, "secret://openai/main");
    assert.equal(JSON.stringify(saved).includes("apiKey"), false);

    const disk = JSON.parse(await readFile(filePath, "utf8"));
    assert.equal(disk.providers[0].secretRef, "secret://openai/main");
    assert.equal(disk.providers[0].projectId, "project-one");
    assert.equal("apiKey" in disk.providers[0], false);

    const listed = await store.listResolved();
    assert.equal(listed[0].secretRef, "secret://openai/main");
    assert.equal(listed[0].apiKey, "");
    assert.equal(JSON.stringify(publicMultiApiProviders(listed)).includes("apiKey"), false);

    await assert.rejects(store.upsert({
      credentialMode: "vault", presetId: "openai", name: "Invalid", baseUrl: "https://api.openai.com/v1",
      apiKey: "inline-key", secretRef: "secret://openai/main", projectId: "project-one", models: ["gpt-test"]
    }), /Choose either/);

    const switched = await store.upsert({
      id: saved.id, credentialMode: "api-key", presetId: "openai", name: "OpenAI via Key",
      protocol: "openai-compatible", baseUrl: "https://api.openai.com/v1", apiKey: "new-inline-key", models: ["gpt-test"]
    });
    assert.equal(switched.credentialSource, "api-key");
    const switchedDisk = JSON.parse(await readFile(filePath, "utf8"));
    assert.equal(switchedDisk.providers[0].apiKey, "new-inline-key");
    assert.equal("secretRef" in switchedDisk.providers[0], false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


test("binary image attachment store keeps image bytes on disk with private permissions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "devmoter-images-"));

  try {
    const store = createMultiApiAttachmentStore({ directory: dir });
    const bytes = Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x11, 0x22]);
    const saved = await store.save({
      name: "../camera/photo.jpg",
      mime: "image/jpeg",
      buffer: bytes
    });

    assert.match(saved.id, /^[0-9a-f-]{36}$/i);
    assert.equal(saved.name.includes("/"), false);

    const entries = await readdir(dir);
    const imageName = entries.find(name => name.endsWith(".jpg"));
    assert.ok(imageName);

    const mode = (await stat(join(dir, imageName))).mode & 0o777;
    assert.equal(mode, 0o600);

    const loaded = await store.read(saved.id);
    assert.deepEqual(loaded.buffer, bytes);
    assert.equal(loaded.mime, "image/jpeg");

    await store.remove(saved.id);
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("attachment cleanup preserves fresh pairs and removes only expired or stale partial data", async () => {
  const dir = await mkdtemp(join(tmpdir(), "devmoter-images-cleanup-"));

  try {
    const store = createMultiApiAttachmentStore({ directory: dir, maxAgeMs: 60_000 });
    const saved = await store.save({ name: "fresh.png", mime: "image/png", buffer: Buffer.from([1, 2, 3]) });
    const orphanId = "123e4567-e89b-42d3-a456-426614174000";
    const orphan = join(dir, `${orphanId}.png`);
    const old = new Date(Date.now() - 10 * 60 * 1000);
    await writeFile(orphan, Buffer.from([9]));
    await utimes(orphan, old, old);
    const expiredId = "123e4567-e89b-42d3-a456-426614174002";
    const expiredMetadata = join(dir, `${expiredId}.json`);
    const expiredImage = join(dir, `${expiredId}.png`);
    await writeFile(expiredImage, Buffer.from([8]));
    await writeFile(expiredMetadata, JSON.stringify({
      id: expiredId,
      name: "expired.png",
      mime: "image/png",
      size: 1,
      extension: ".png",
      createdAt: Date.now() - 120_000
    }));

    await store.cleanup();
    assert.deepEqual((await readdir(dir)).sort(), [`${saved.id}.json`, `${saved.id}.png`].sort());
    assert.ok((await readdir(dir)).includes(`${orphanId}.png`) === false, "stale orphan image should be removed");

    const valid = await store.read(saved.id);
    assert.equal(valid.mime, "image/png");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("attachment cleanup keeps young partial uploads so interrupted writes are not raced", async () => {
  const dir = await mkdtemp(join(tmpdir(), "devmoter-images-partial-"));

  try {
    const store = createMultiApiAttachmentStore({ directory: dir, maxAgeMs: 60_000 });
    const orphanId = "123e4567-e89b-42d3-a456-426614174001";
    await writeFile(join(dir, `${orphanId}.jpg`), Buffer.from([1]));
    await writeFile(join(dir, `.${orphanId}.json.123.tmp`), "partial");

    await store.cleanup();
    const entries = await readdir(dir);
    assert.ok(entries.includes(`${orphanId}.jpg`));
    assert.ok(entries.includes(`.${orphanId}.json.123.tmp`));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("attachment removal deletes image bytes even when metadata extension is inconsistent", async () => {
  const dir = await mkdtemp(join(tmpdir(), "devmoter-images-inconsistent-"));

  try {
    const store = createMultiApiAttachmentStore({ directory: dir });
    const saved = await store.save({ name: "photo.png", mime: "image/png", buffer: Buffer.from([1]) });
    const metadataPath = join(dir, `${saved.id}.json`);
    const record = JSON.parse(await readFile(metadataPath, "utf8"));
    record.mime = "image/jpeg";
    await writeFile(metadataPath, JSON.stringify(record), { mode: 0o600 });

    await store.remove(saved.id);
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("provider connection test fetches model ids without returning the API key", async () => {
  let request = null;
  const result = await testMultiApiProvider({
    name: "Demo",
    protocol: "openai-compatible",
    baseUrl: "https://example.test/v1",
    apiKey: "connection-secret",
    models: []
  }, async (url, init) => {
    request = { url, init };
    return new Response(JSON.stringify({
      data: [{ id: "model-a" }, { id: "model-b" }]
    }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  });

  assert.equal(request.url, "https://example.test/v1/models");
  assert.equal(request.init.headers.authorization, "Bearer connection-secret");
  assert.equal(request.init.redirect, "error");
  assert.deepEqual(result, { ok: true, models: ["model-a", "model-b"] });
  assert.equal(JSON.stringify(result).includes("connection-secret"), false);
});

test("multi-api chat calls OpenAI-compatible endpoint", async () => {
  const providers = loadMultiApiProviders({
    DEVMOTER_LLM_PROVIDERS_JSON: config,
    DEMO_KEY: "super-secret"
  });

  let request = null;
  const result = await runMultiApiChat(
    providers,
    {
      providerId: "demo",
      model: "demo-fast",
      messages: [{ role: "user", content: "hello" }]
    },
    async (url, init) => {
      request = { url, init };
      return new Response(JSON.stringify({
        choices: [{ message: { role: "assistant", content: "hi" } }],
        usage: { total_tokens: 2 }
      }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
  );

  assert.equal(request.url, "https://example.test/v1/chat/completions");
  assert.equal(request.init.headers.authorization, "Bearer super-secret");
  assert.equal(JSON.parse(request.init.body).model, "demo-fast");
  assert.equal(result.message.content, "hi");
});

test("multi-api chat supports Anthropic Messages API directly", async () => {
  const providers = [{
    id: "claude",
    name: "Claude",
    presetId: "anthropic",
    protocol: "anthropic",
    baseUrl: "https://api.anthropic.com/v1",
    apiKey: "anthropic-secret",
    models: ["claude-test"],
    source: "file"
  }];

  let request = null;
  const result = await runMultiApiChat(
    providers,
    {
      providerId: "claude",
      model: "claude-test",
      reasoning: "high",
      messages: [
        { role: "system", content: "Be concise." },
        { role: "user", content: "hello" }
      ]
    },
    async (url, init) => {
      request = { url, init };
      return new Response(JSON.stringify({
        content: [{ type: "text", text: "hello back" }],
        usage: { input_tokens: 2, output_tokens: 2 }
      }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
  );

  const body = JSON.parse(request.init.body);
  assert.equal(request.url, "https://api.anthropic.com/v1/messages");
  assert.equal(request.init.headers["x-api-key"], "anthropic-secret");
  assert.equal(request.init.headers["anthropic-version"], "2023-06-01");
  assert.equal(body.system, "Be concise.");
  assert.deepEqual(body.messages, [{ role: "user", content: "hello" }]);
  assert.deepEqual(body.thinking, { type: "adaptive" });
  assert.deepEqual(body.output_config, { effort: "high" });
  assert.equal(result.reasoning, "high");
  assert.equal(result.message.content, "hello back");
});


test("OpenAI-compatible vision resolves local attachment ids only at outbound request time", async () => {
  const providers = [{
    id: "openai-ui",
    name: "OpenAI",
    presetId: "openai",
    protocol: "openai-compatible",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "openai-secret",
    models: ["vision-model"],
    source: "file"
  }];

  const payload = {
    providerId: "openai-ui",
    model: "vision-model",
    reasoning: "high",
    messages: [{
      role: "user",
      content: "what is in this image?",
      attachments: [{
        id: "11111111-1111-4111-8111-111111111111",
        name: "photo.png",
        mime: "image/png"
      }]
    }]
  };

  assert.equal(JSON.stringify(payload).includes("base64"), false);

  let request = null;
  const result = await runMultiApiChat(
    providers,
    payload,
    async (url, init) => {
      request = { url, init };
      return new Response(JSON.stringify({
        choices: [{ message: { role: "assistant", content: "a test image" } }]
      }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    },
    {
      attachmentStore: {
        async read(id) {
          assert.equal(id, "11111111-1111-4111-8111-111111111111");
          return {
            id,
            name: "photo.png",
            mime: "image/png",
            size: 4,
            buffer: Buffer.from([1, 2, 3, 4])
          };
        }
      }
    }
  );

  const body = JSON.parse(request.init.body);
  assert.equal(body.reasoning_effort, "high");
  assert.equal(body.messages[0].content[0].type, "text");
  assert.equal(body.messages[0].content[1].type, "image_url");
  assert.match(body.messages[0].content[1].image_url.url, /^data:image\/png;base64,/);
  assert.equal(result.message.content, "a test image");
});

test("multi-api chat rejects models outside the configured allowlist", async () => {
  const providers = loadMultiApiProviders({
    DEVMOTER_LLM_PROVIDERS_JSON: config,
    DEMO_KEY: "super-secret"
  });

  await assert.rejects(
    runMultiApiChat(providers, {
      providerId: "demo",
      model: "not-allowed",
      messages: [{ role: "user", content: "hello" }]
    }, async () => {
      throw new Error("fetch should not be called");
    }),
    /not allowed/
  );
});

test("Secret Broker providers keep only a lease id and send through the Security Agent", async () => {
  const dir = await mkdtemp(join(tmpdir(), "devmoter-api-"));
  const filePath = join(dir, "llm-providers.json");
  try {
    const store = createMultiApiStore({ filePath, env: {} });
    await assert.rejects(store.upsert({ presetId: "openai", name: "OpenAI", credentialMode: "broker", brokerLeaseId: "../x", models: ["gpt-test"] }), /lease id/);
    await assert.rejects(store.upsert({ presetId: "openai", name: "OpenAI", credentialMode: "broker", apiKey: "sk-x", brokerLeaseId: "lease_abc", models: ["gpt-test"] }), /Secret Broker/);
    const saved = await store.upsert({ presetId: "openai", name: "OpenAI", credentialMode: "broker", brokerLeaseId: "lease_abc", models: ["gpt-test"] });
    assert.deepEqual([saved.ready, saved.credentialSource, saved.brokerLeaseId], [true, "broker", "lease_abc"]);
    const disk = JSON.parse(await readFile(filePath, "utf8"));
    assert.equal(disk.providers[0].brokerLeaseId, "lease_abc");
    assert.equal("apiKey" in disk.providers[0], false);

    const [provider] = await store.listResolved();
    assert.throws(() => throughSecretBroker(provider, null), error => error.status === 503);
    const gate = { forwardBase: (lease, upstream) => ({ ok: true, baseUrl: `http://127.0.0.1:8795/v1/broker/forward/${lease}${new URL(upstream).pathname}`, apiKey: "service-token" }) };
    const brokered = throughSecretBroker(provider, gate);
    assert.equal(throughSecretBroker({ ...provider, brokerLeaseId: "" }, gate).baseUrl, provider.baseUrl);

    let seen;
    const fetchImpl = async (url, init) => {
      seen = { url: String(url), auth: init.headers.authorization };
      return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "hi" } }] }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const result = await runMultiApiChat([brokered], { providerId: provider.id, model: "gpt-test", messages: [{ role: "user", content: "hello" }] }, fetchImpl);
    assert.equal(result.message.content, "hi");
    assert.deepEqual(seen, { url: "http://127.0.0.1:8795/v1/broker/forward/lease_abc/v1/chat/completions", auth: "Bearer service-token" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("#97: runMultiApiChat recovers cleanly after empty, failed, and timed-out responses without automatic retries", async () => {
  const providers = loadMultiApiProviders({
    DEVMOTER_LLM_PROVIDERS_JSON: config,
    DEMO_KEY: "super-secret"
  });
  const payload = {
    providerId: providers[0].id,
    model: providers[0].models[0],
    messages: [{ role: "user", content: "hello" }]
  };

  let calls = 0;
  await assert.rejects(
    runMultiApiChat(providers, payload, async () => {
      calls += 1;
      return new Response("", { status: 200, headers: { "content-type": "application/json" } });
    }),
    /unsupported OpenAI-compatible response shape/i
  );
  assert.equal(calls, 1, "empty response must not trigger automatic retries");

  calls = 0;
  await assert.rejects(
    runMultiApiChat(providers, payload, async () => {
      calls += 1;
      return new Response(JSON.stringify({ error: { message: "bad gateway" } }), { status: 502, headers: { "content-type": "application/json" } });
    }),
    /bad gateway/i
  );
  assert.equal(calls, 1, "provider error must not trigger automatic retries");

  calls = 0;
  await assert.rejects(
    runMultiApiChat(providers, payload, async () => {
      calls += 1;
      throw new DOMException("The operation timed out.", "TimeoutError");
    }),
    /timed out/i
  );
  assert.equal(calls, 1, "timeout must not trigger automatic retries");

  const recovered = await runMultiApiChat(providers, {
    ...payload,
    messages: [{ role: "user", content: "retry manually" }]
  }, async () => {
    calls += 1;
    return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "recovered" } }] }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  });
  assert.equal(calls, 2);
  assert.equal(recovered.message.content, "recovered");
});

test("#118: chat timeout, mid-stream disconnect, and abort do not retry or hang", async () => {
  const provider = {
    id: "p1",
    presetId: "openai",
    name: "OpenAI",
    baseUrl: "https://api.example.com/v1",
    apiKey: "sk-test",
    models: ["gpt-test"],
    ready: true
  };
  const payload = { providerId: "p1", model: "gpt-test", messages: [{ role: "user", content: "hello" }] };

  // 1. Timeout error does not retry
  let calls = 0;
  await assert.rejects(
    runMultiApiChat([provider], payload, async () => {
      calls += 1;
      throw new DOMException("The operation timed out.", "TimeoutError");
    }),
    error => error.name === "TimeoutError"
  );
  assert.equal(calls, 1);

  // 2. Mid-stream disconnect fails cleanly without retry
  calls = 0;
  await assert.rejects(
    runMultiApiChat([provider], payload, async () => {
      calls += 1;
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"choices":[{"message":'));
          controller.error(new Error("socket hang up"));
        }
      });
      return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
    }),
    /unsupported OpenAI-compatible response shape/
  );
  assert.equal(calls, 1);

  // 3. Pre-aborted signal never calls fetch
  calls = 0;
  const controller = new AbortController();
  controller.abort(new DOMException("Aborted", "AbortError"));
  await assert.rejects(
    runMultiApiChat([provider], payload, async () => {
      calls += 1;
      throw new Error("should not be called");
    }, { signal: controller.signal }),
    error => error.name === "AbortError"
  );
  assert.equal(calls, 0);
});
