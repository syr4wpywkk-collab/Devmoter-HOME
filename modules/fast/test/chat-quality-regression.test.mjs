import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { runMultiApiChat } from "../server/multi-api.mjs";

const fastRoot = path.resolve(import.meta.dirname, "..");

const mockProvider = {
  id: "mock-openai",
  name: "Mock OpenAI",
  protocol: "openai-compatible",
  baseUrl: "https://api.example.com/v1",
  apiKey: "sk-test-1234567890",
  models: ["gpt-test"],
  defaultModel: "gpt-test",
  ready: true
};

test("#109: multi-api chat handles communication disconnect, empty response, HTTP error, and user abort", async () => {
  const payload = {
    providerId: mockProvider.id,
    model: "gpt-test",
    messages: [{ role: "user", content: "hello" }]
  };

  // 1. Communication disconnect
  await assert.rejects(
    () =>
      runMultiApiChat([mockProvider], payload, async () => {
        throw new Error("ECONNRESET");
      }),
    /ECONNRESET/
  );

  // 2. Empty response from provider
  const emptyResult = await runMultiApiChat([mockProvider], payload, async () =>
    new Response(JSON.stringify({ choices: [{ message: { content: "" } }] }), {
      status: 200,
      headers: { "content-type": "application/json" }
    })
  );
  assert.equal(emptyResult.message.content, "");

  // 3. Mid-request HTTP error
  await assert.rejects(
    () =>
      runMultiApiChat([mockProvider], payload, async () =>
        new Response(JSON.stringify({ error: { message: "Upstream 500" } }), {
          status: 500,
          headers: { "content-type": "application/json" }
        })
      ),
    /Upstream 500/
  );

  // 4. User abort cancels outbound request
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () =>
      runMultiApiChat(
        [mockProvider],
        payload,
        async () => new Response("{}", { status: 200 }),
        { signal: controller.signal }
      ),
    err => err?.name === "AbortError"
  );
});

test("#110: opencode and codex guard against cross-session streaming event mixing", () => {
  const opencodeSrc = fs.readFileSync(path.join(fastRoot, "src/opencode.ts"), "utf8");
  const codexSrc = fs.readFileSync(path.join(fastRoot, "src/codex.ts"), "utf8");

  assert.match(opencodeSrc, /if \(sessionID && sessionID !== activeSession\?\.id\)/);
  assert.match(codexSrc, /return !threadId \|\| threadId === activeThreadId/);
});

test("#111: chat inputs guard Enter submission with isComposing and preserve Shift+Enter", () => {
  for (const relPath of [
    "src/api-chat.ts",
    "src/opencode.ts",
    "src/codex.ts",
    "src/qwen-chat.ts",
    "src/devin-chat.ts"
  ]) {
    const src = fs.readFileSync(path.join(fastRoot, relPath), "utf8");
    assert.match(src, /isComposing/, `${relPath} must check isComposing`);
    assert.match(src, /shiftKey/, `${relPath} must preserve Shift+Enter`);
  }
});
