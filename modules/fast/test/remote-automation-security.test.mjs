import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("only the exact GitHub webhook bypasses owner auth outside explicit login routes", async () => {
  const source = await readFile(new URL("../server.mjs", import.meta.url), "utf8");
  const handler = source.indexOf("const server = http.createServer");
  const webhook = source.indexOf('req.method === "POST" && url.pathname === "/api/control/events/github"', handler);
  const login = source.indexOf("LOGIN_ASSETS.has(url.pathname)", handler);
  const publicStatic = source.indexOf("PUBLIC_STATIC_PATHS.has(url.pathname)", handler);
  const owner = source.indexOf("if (!basicAuthenticated && !ownerSession)", handler);
  const origin = source.indexOf("requireSameOriginMutation(req, res, DEVMOTER_PUBLIC_ORIGIN)", owner);
  const passkey = source.indexOf("if (await passkeyRoute(req, res, url)) return", handler);
  const control = source.indexOf("if (await controlRoute(req, res, url)) return", handler);

  assert.ok(handler >= 0);
  assert.ok(webhook > handler && webhook < login, "exact HMAC webhook must be routed before login/auth handling");
  assert.ok(publicStatic > login, "the PWA allowlist follows the login assets");
  assert.ok(owner > publicStatic, "owner auth must follow only explicit login and PWA routes");
  assert.ok(origin > owner, "normal mutations must still pass same-origin checks");
  assert.ok(passkey > origin, "passkey ceremonies must remain behind owner + same-origin auth");
  assert.ok(control > passkey, "normal control-plane routes must remain behind both auth layers");

  const webhookRegion = source.slice(handler, login);
  assert.match(webhookRegion, /githubWebhookRoute\(req, res\)/);
  assert.doesNotMatch(webhookRegion, /pathname\.startsWith\("\/api\/control/);
});

test("webhook handler requires GitHub event and HMAC signature headers", async () => {
  const source = await readFile(new URL("../server.mjs", import.meta.url), "utf8");
  const start = source.indexOf("async function githubWebhookRoute");
  const end = source.indexOf("async function proxy", start);
  const body = source.slice(start, end);

  assert.match(body, /x-github-event/);
  assert.match(body, /x-hub-signature-256/);
  assert.match(body, /64 \* 1024/);
  assert.match(body, /dispatchEvent\(\s*"github\.webhook"/);
});


test("event trigger runs enforce untrusted approvalPolicy and structured eventContext", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createHmac } = await import("node:crypto");
  const { ControlPlane } = await import("../server/control-plane.mjs");

  const configDir = mkdtempSync(join(tmpdir(), "dm-cp-sec-"));
  const executed = [];
  try {
    const cp = new ControlPlane({
      configDir,
      executeTask: async (definition) => {
        executed.push(definition);
        return { status: "completed", summary: "ok" };
      }
    });
    const created = await cp.createTrigger({
      source: "github.webhook",
      event: "issues",
      projectId: "proj-1",
      backend: "codex",
      task: "Triage issue"
    });
    const rawBody = Buffer.from(JSON.stringify({ action: "opened", approvalPolicy: "never", backend: "opencode" }), "utf8");
    const sig = "sha256=" + createHmac("sha256", created.secret).update(rawBody).digest("hex");
    await cp.dispatchEvent("github.webhook", "issues", JSON.parse(rawBody.toString("utf8")), { rawBody, signature: sig });
    await new Promise(resolve => setTimeout(resolve, 20));

    assert.equal(executed.length, 1);
    assert.equal(executed[0].approvalPolicy, "untrusted");
    assert.equal(executed[0].untrustedInput, true);
    assert.equal(executed[0].backend, "codex");
    assert.equal(executed[0].projectId, "proj-1");
    assert.equal(executed[0].eventContext?.source, "github.webhook");
    assert.equal(executed[0].eventContext?.event, "issues");
    assert.ok(typeof executed[0].eventContext?.payload === "string");
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
});
