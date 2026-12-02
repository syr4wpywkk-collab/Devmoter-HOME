import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { FAST_UI_API, basicCodexRequest, fastLoopbackFetch, fastUiRoute } from "../server/fast-ui-gateway.ts";
import { fastUiAssetPath } from "../server/fast-ui-static.ts";

test("basic screen allows existing Codex text operations, not authority overrides", () => {
  const p = { threadId: "thread-1", clientUserMessageId: "msg-1", input: [{ type: "text", text: "hello" }] };
  assert.deepEqual(basicCodexRequest({ method: "turn/start", params: p }), { method: "turn/start", text: "hello", mutation: true });
  for (const params of [{ ...p, cwd: "/tmp" }, { ...p, sandboxPolicy: "danger-full-access" }, { ...p, input: [{ type: "localImage", path: "/tmp/file" }] }]) {
    assert.equal(basicCodexRequest({ method: "turn/start", params }), null);
  }
  assert.equal(basicCodexRequest({ method: "thread/fork", params: {} }), null);
  assert.equal(fastUiRoute("GET", FAST_UI_API + "/codex/events"), "/api/codex/events");
  assert.equal(fastUiRoute("GET", FAST_UI_API + "/dev/session-context?projectId=project-1"), "/api/dev/session-context?projectId=project-1");
  assert.equal(fastUiRoute("POST", FAST_UI_API + "/terminal/sessions"), null);
});
test("only trusted mounted UI assets are served", () => {
  assert.equal(fastUiAssetPath("/apps/fast/"), "/index.html");
  assert.equal(fastUiAssetPath("/apps/fast/login.js"), "/login.js");
  assert.equal(fastUiAssetPath("/apps/fast/assets/index-123.js"), "/assets/index-123.js");
  for (const p of ["sw.js", "manifest.webmanifest", "pair.html", "assets/x.js.map", "../home/index.html", "%2e%2e/x.js", "api/projects"]) assert.equal(fastUiAssetPath("/apps/fast/" + p), null);
});
test("real loopback HTTP preserves the actual public Host instead of local bootstrap authority", async () => {
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ host: req.headers.host, origin: req.headers.origin }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = (server.address() as { port: number }).port;
    const res = await fastLoopbackFetch("http://127.0.0.1:" + port + "/api/auth/status", {
      headers: { host: "pc.example.ts.net", origin: "https://pc.example.ts.net" }
    });
    assert.deepEqual(await res.json(), { host: "pc.example.ts.net", origin: "https://pc.example.ts.net" });
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
