import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { detectHost } from "../src/build/host.ts";
import { makeService, mockServer, createApproveBuild, dirContains } from "./helpers.ts";

const sandbox = detectHost().sandbox.bubblewrap;
const SECRET = "wrapper-test-secret-value-7d3f9a";

test("API Native: generated against a mock API, key stays in the gateway", { skip: !sandbox && "bubblewrap not available" }, async () => {
  const api = await mockServer((req, res) => {
    if (req.url === "/openapi.json") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ openapi: "3.0.0", info: { title: "Items" }, paths: { "/items": { get: { operationId: "listItems", summary: "Items" } }, "/echo": { get: { operationId: "echo" } }, "/escaped": { get: { operationId: "escaped" } }, "/big": { get: { operationId: "big" } }, "/dup": { get: { operationId: "dup" } }, "/nums": { get: { operationId: "nums" } }, "/items/{id}": { get: {} } } }));
    }
    if (req.headers.authorization !== `Bearer ${SECRET}`) { res.writeHead(401); return res.end("{}"); }
    res.writeHead(200, { "content-type": "application/json", "set-cookie": "s=1" });
    if (req.url === "/echo") return res.end(JSON.stringify({ youSent: req.headers.authorization }));
    if (req.url === "/nums") return res.end(`{"a":1.10,"b":1e400,"c":0.1000000000000000055511151231257827}`);
    if (req.url === "/dup") return res.end(`{"k":"${SECRET}","k":"x","n":12345678901234567890123}`);
    if (req.url === "/big") return res.end('{"id":12345678901234567890123}');
    if (req.url === "/escaped") return res.end(`{"k":"${[...SECRET].map((c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")).join("")}"}`);
    return res.end(JSON.stringify([{ id: 1, name: "alpha" }, { id: 2, name: "beta" }]));
  });
  const service = makeService({ env: { ITEMS_API_KEY: SECRET } });
  try {
    const id = await createApproveBuild(service, {
      name: "Items Client", apiSpecUrl: `${api.origin}/openapi.json`, apiBaseUrl: api.origin, allowPrivateNetwork: true,
      apiSecret: { ref: "env:ITEMS_API_KEY", header: "Authorization", scheme: "Bearer " }, platforms: ["pwa", "tauri"]
    });
    const { manifest } = service.getApp(id);
    assert.equal(manifest.mode, "api-native");
    assert.deepEqual(manifest.platforms, ["pwa"]);
    assert.deepEqual(manifest.target.operations.map((o) => o.id), ["listItems", "echo", "escaped", "big", "dup", "nums"]);
    assert.deepEqual(manifest.secrets.map((s) => s.ref), ["env:ITEMS_API_KEY"]);
    assert.equal(dirContains(service.config.dataDir, SECRET).length, 0, "the key is never written to disk");

    const { running } = await service.start(id);
    const headers = { "x-wrapper-app": "1" };
    const items = await fetch(`${running!.url}__wrapper/api/listItems`, { headers });
    assert.equal(items.status, 200);
    assert.deepEqual(await items.json(), [{ id: 1, name: "alpha" }, { id: 2, name: "beta" }]);
    assert.equal(items.headers.get("set-cookie"), null, "upstream headers are not forwarded");
    const echo = await (await fetch(`${running!.url}__wrapper/api/echo`, { headers })).text();
    assert.ok(!echo.includes(SECRET), "a key reflected by the API is redacted");
    assert.match(echo, /\[redacted\]/);
    const escaped = await (await fetch(`${running!.url}__wrapper/api/escaped`, { headers })).json() as { k: string };
    assert.equal(escaped.k, "[redacted]", "a JSON-escaped key is redacted after decoding");
    assert.equal(await (await fetch(`${running!.url}__wrapper/api/big`, { headers })).text(), '{"id":12345678901234567890123}', "large integers survive re-serialization");
    const dup = await (await fetch(`${running!.url}__wrapper/api/dup`, { headers })).text();
    assert.ok(!dup.includes(SECRET), "an overwritten duplicate member cannot carry the key");
    assert.match(dup, /12345678901234567890123/);
    assert.equal(await (await fetch(`${running!.url}__wrapper/api/nums`, { headers })).text(), '{"a":1.10,"b":1e400,"c":0.1000000000000000055511151231257827}', "number spellings are preserved");
    assert.equal((await fetch(`${running!.url}__wrapper/api/notListed`, { headers })).status, 404);
    assert.equal((await fetch(`${running!.url}__wrapper/api/listItems`, { headers: { ...headers, origin: "https://evil.example.com" } })).status, 403);
    assert.equal((await fetch(`${running!.url}__wrapper/api/listItems`, { method: "POST", headers })).status, 405);
    const html = await (await fetch(running!.url)).text();
    assert.ok(!html.includes(SECRET));
    assert.equal(service.logs(id).some((l) => l.includes(SECRET)), false, "the key is not logged");
    assert.equal(service.activity.list(500).some((e) => e.detail.includes(SECRET)), false);
  } finally {
    await service.shutdown();
    await api.close();
  }
});

test("API Native: a missing secret refuses to start", async () => {
  const api = await mockServer((_req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ openapi: "3.0.0", paths: { "/items": { get: {} } } })); });
  const service = makeService({ env: {}, buildCheck: async () => ({ ok: true, output: "ok" }) });
  try {
    const id = await createApproveBuild(service, { name: "No Key", apiSpecUrl: `${api.origin}/openapi.json`, apiBaseUrl: api.origin, allowPrivateNetwork: true, apiSecret: { ref: "env:MISSING_KEY", header: "Authorization" } });
    await assert.rejects(service.start(id), /secret not configured/);
    assert.ok(fs.existsSync(path.join(service.config.dataDir, "apps", id)));
  } finally {
    await service.shutdown();
    await api.close();
  }
});
