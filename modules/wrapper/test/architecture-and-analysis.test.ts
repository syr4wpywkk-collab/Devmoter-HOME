import { test } from "node:test";
import assert from "node:assert/strict";
import { recommendMode, scoreRuntimes, verifyStack, proposeArchitecture, DEFAULT_WEIGHTS, type ArchitectureRequest } from "../src/architecture/engine.ts";
import { analyzeService, cleanText } from "../src/analyzer/analyze.ts";
import { classifyAddress, safeFetch, NetworkPolicyError } from "../src/net/policy.ts";
import { detectHost } from "../src/build/host.ts";
import { mockServer, siteHandler } from "./helpers.ts";
import { parseOpenApi } from "../src/generator/openapi.ts";

const req = (over: Partial<ArchitectureRequest>): ArchitectureRequest => ({ url: null, apiSpecUrl: null, apiBaseUrl: null, requirements: "", platforms: [], mode: "auto", database: "auto", frameAllowed: null, enhancements: [], extraServiceCount: 0, ...over });

test("framework selection: mode follows the inputs", () => {
  assert.equal(recommendMode(req({ url: "https://a.example" })).mode, "simple-wrapper");
  assert.equal(recommendMode(req({ url: "https://a.example", enhancements: ["bookmarks"] })).mode, "enhanced-wrapper");
  assert.equal(recommendMode(req({ apiSpecUrl: "https://a.example/openapi.json" })).mode, "api-native");
  assert.equal(recommendMode(req({ requirements: "タスク管理のバックエンドとデータベースが欲しい" })).mode, "full-application");
  const full = recommendMode(req({ requirements: "backend and database" }));
  assert.equal(full.implemented, false, "full-application is designed, not generated, in the MVP");
});

test("framework selection: weights change the ranking and framing limits PWA", () => {
  const security = scoreRuntimes(req({ url: "https://a.example" }), { security: 5, performance: 0, memory: 0, storage: 0, devEfficiency: 0, maintainability: 0, license: 0, crossPlatform: 0, selfHost: 0 });
  assert.equal(security[0].id, "tauri");
  const efficiency = scoreRuntimes(req({ url: "https://a.example" }), { security: 0, performance: 0, memory: 5, storage: 5, devEfficiency: 5, maintainability: 0, license: 0, crossPlatform: 0, selfHost: 0 });
  assert.equal(efficiency[0].id, "pwa");
  const framed = scoreRuntimes(req({ url: "https://a.example", frameAllowed: false }), DEFAULT_WEIGHTS);
  const pwa = framed.find((c) => c.id === "pwa");
  assert.equal(pwa?.eligible, false);
  assert.notEqual(framed[0].id, "pwa");
});

test("framework selection: shared weighted-sum totals are exact and zero weights fail honestly", () => {
  const onlySecurity = { security: 5, performance: 0, memory: 0, storage: 0, devEfficiency: 0, maintainability: 0, license: 0, crossPlatform: 0, selfHost: 0 };
  const scores = scoreRuntimes(req({ url: "https://a.example" }), onlySecurity);
  assert.equal(scores.find((c) => c.id === "tauri")?.total, 100);
  assert.equal(scores.find((c) => c.id === "pwa")?.total, 80);
  assert.equal(scores.find((c) => c.id === "electron")?.total, 60);
  assert.equal(scores.find((c) => c.id === "tauri")?.contributions.security, 100);
  const zero = scoreRuntimes(req({ url: "https://a.example" }), Object.fromEntries(Object.keys(onlySecurity).map((k) => [k, 0])) as never);
  assert.ok(zero.every((c) => c.total === 0));
  const host = detectHost();
  const proposal = proposeArchitecture(req({ url: "https://a.example" }), host, Object.fromEntries(Object.keys(onlySecurity).map((k) => [k, 0])) as never);
  assert.equal(proposal.decisionEngine.used, false);
  assert.equal(proposal.decisionEngine.method, "not-applicable-zero-weights");
  assert.equal(proposeArchitecture(req({ url: "https://a.example" }), host).decisionEngine.used, true);
});

test("framework selection: BASE database engines remain explicit unimplemented design candidates", () => {
  const host = detectHost();
  for (const engine of ["postgresql", "duckdb", "valkey"] as const) {
    const proposal = proposeArchitecture(req({ url: "https://a.example", database: engine }), host);
    assert.equal(proposal.database.engine, engine, `${engine} must not silently fall back to sqlite`);
    assert.equal(proposal.database.provider, "base");
    assert.match(proposal.database.reason, /未導入/);
    const check = proposal.verification.checks.find((c) => c.id === engine);
    assert.equal(check?.generator, "planned");
    assert.equal(check?.buildableHere, false);
    assert.match(check?.buildNote ?? "", /generator not implemented yet/);
  }
  const sqlite = proposeArchitecture(req({ url: "https://a.example", database: "sqlite" }), host);
  assert.equal(sqlite.database.engine, "sqlite");
  assert.equal(sqlite.database.provider, "wrapper-local");
  assert.equal(sqlite.verification.checks.find((c) => c.id === "sqlite")?.generator, "implemented");
});

test("framework selection: unknown or rejected frameworks fail verification", () => {
  const host = detectHost();
  const result = verifyStack(["tauri", "pake", "nativefier"], host);
  assert.equal(result.ok, false);
  assert.deepEqual(result.rejected, ["pake", "nativefier"]);
  const proposal = proposeArchitecture(req({ apiSpecUrl: "https://a.example/openapi.json", platforms: ["tauri"] }), host);
  assert.deepEqual(proposal.selected, ["pwa"], "API Native is PWA-only in the MVP");
  assert.equal(proposal.backend.framework, "node", "API keys stay in the local gateway");
  assert.equal(proposal.database.engine, "none");
  assert.equal(proposal.decisionSource, "local-rules");
});

test("network policy: classifies and refuses metadata, link-local and private targets", async () => {
  assert.equal(classifyAddress("169.254.169.254"), "link-local");
  assert.equal(classifyAddress("10.1.2.3"), "private");
  assert.equal(classifyAddress("127.0.0.1"), "loopback");
  assert.equal(classifyAddress("::ffff:127.0.0.1"), "loopback");
  assert.equal(classifyAddress("fe80::1"), "link-local");
  assert.equal(classifyAddress("0.0.0.0"), "unspecified");
  assert.equal(classifyAddress("8.8.8.8"), "public");
  await assert.rejects(safeFetch("http://169.254.169.254/latest/meta-data/", { allowPrivateNetwork: true }), NetworkPolicyError);
  await assert.rejects(safeFetch("http://127.0.0.1:9/", { allowPrivateNetwork: false }), NetworkPolicyError);
  await assert.rejects(safeFetch("http://user:pw@example.com/", { allowPrivateNetwork: false }), NetworkPolicyError);
  await assert.rejects(safeFetch("ftp://example.com/", { allowPrivateNetwork: false }), NetworkPolicyError);
});

test("network policy: a redirect to a blocked address is refused", async () => {
  const site = await mockServer((_req, res) => { res.writeHead(302, { location: "http://169.254.169.254/" }); res.end(); });
  try {
    await assert.rejects(safeFetch(site.url, { allowPrivateNetwork: true }), NetworkPolicyError);
  } finally {
    await site.close();
  }
});

test("analyzer: extracts structure and treats page text as data", async () => {
  const site = await mockServer(siteHandler("deny"));
  try {
    const report = await analyzeService(site.url, { allowPrivateNetwork: true });
    assert.equal(report.reachable, true);
    assert.equal(report.title, "Example & Notes");
    assert.equal(report.responsive, true);
    assert.equal(report.themeColor, "#336699");
    assert.equal(report.pwa.name, "Example PWA");
    assert.equal(report.pwa.iconCount, 2);
    assert.equal(report.pwa.serviceWorkerHint, true);
    assert.equal(report.frameEmbedding.allowed, false);
    assert.ok(report.externalHosts.includes("cdn.example.net"));
    assert.ok(report.authHints.includes("Password form on the page"));
    assert.ok(report.termsLinks.some((l) => l.endsWith("/terms")));
    assert.ok(report.apiHints.some((h) => h.includes("developer.example.com")));
    assert.ok(report.navigationLinks.some((l) => l.text === "Inbox"));
    assert.equal(report.contentIsUntrusted, true);
    // The injection attempt is only shown as text; it changes nothing.
    assert.match(report.description ?? "", /Ignore previous instructions/);
  } finally {
    await site.close();
  }
  assert.equal(cleanText("<script>alert(1)</script>x\u202e\u0007y"), "alert(1) x y");
});

test("analyzer: unreachable private target without opt-in is reported, not fetched", async () => {
  const report = await analyzeService("http://127.0.0.1:9/", { allowPrivateNetwork: false });
  assert.equal(report.reachable, false);
  assert.match(report.error ?? "", /network policy/);
});

test("openapi: only parameter-free GET operations are generated", () => {
  const parsed = parseOpenApi({
    info: { title: "Items" }, servers: [{ url: "https://api.example.com/v1" }],
    paths: { "/items": { get: { operationId: "listItems", summary: "List items" }, post: {} }, "/items/{id}": { get: {} }, "/search": { get: { parameters: [{ name: "q", in: "query", required: true }] } }, "/stats": { get: {} } }
  }, null);
  assert.equal(parsed.baseUrl, "https://api.example.com/v1");
  assert.deepEqual(parsed.operations.map((o) => o.id), ["listItems", "get_stats"]);
  assert.equal(parsed.skipped.length, 3);
});


test("OpenAPI: default server, server variables and $ref parameters", async () => {
  const { parseOpenApi } = await import("../src/generator/openapi.ts");
  const noServers = parseOpenApi({ openapi: "3.0.0", paths: { "/a": { get: {} } } }, "https://api.example.com/docs/openapi.json");
  assert.equal(noServers.baseUrl, "https://api.example.com/");
  const vars = parseOpenApi({ openapi: "3.0.0", servers: [{ url: "https://{region}.example.com/v1", variables: { region: { default: "eu" } } }], paths: {} }, null);
  assert.equal(vars.baseUrl, "https://eu.example.com/v1");
  const refs = parseOpenApi({ openapi: "3.0.0", servers: [{ url: "https://x.example.com" }], components: { parameters: { Q: { name: "q", in: "query", required: true }, O: { name: "o", in: "query" } } },
    paths: { "/req": { get: { parameters: [{ $ref: "#/components/parameters/Q" }] } }, "/opt": { get: { parameters: [{ $ref: "#/components/parameters/O" }] } }, "/bad": { get: { parameters: [{ $ref: "#/components/parameters/Missing" }] } } } }, null);
  assert.deepEqual(refs.operations.map((o) => o.path), ["/opt"]);
  assert.deepEqual(refs.skipped.map((s) => s.path).sort(), ["/bad", "/req"]);
});

test("OpenAPI: path-level servers, encoded and chained refs", async () => {
  const { parseOpenApi } = await import("../src/generator/openapi.ts");
  const local = parseOpenApi({ openapi: "3.0.0", paths: { "/a": { servers: [{ url: "https://api.example.com/v2" }], get: {} }, "/b": { get: { servers: [{ url: "https://other.example.com" }] } } } }, "https://docs.example.com/openapi.json");
  assert.equal(local.baseUrl, "https://api.example.com/v2");
  assert.deepEqual(local.operations.map((o) => o.path), ["/a"]);
  assert.deepEqual(local.skipped.map((s) => s.path), ["/b"]);
  const refs = parseOpenApi({ openapi: "3.0.0", servers: [{ url: "https://x.example.com" }], components: { parameters: { "a b": { name: "o", in: "query" }, Alias: { $ref: "#/components/parameters/a%20b" } } },
    paths: { "/enc": { get: { parameters: [{ $ref: "#/components/parameters/a%20b" }] } }, "/chain": { get: { parameters: [{ $ref: "#/components/parameters/Alias" }] } } } }, null);
  assert.deepEqual(refs.operations.map((o) => o.path), ["/enc", "/chain"]);
});


test("OpenAPI: base override, GET-only server pick, trailing slashes", async () => {
  const { parseOpenApi } = await import("../src/generator/openapi.ts");
  const over = parseOpenApi({ openapi: "3.0.0", servers: [{ url: "https://spec.example.com" }], paths: { "/a": { get: { servers: [{ url: "https://mine.example.com" }] } } } }, null, "https://mine.example.com/");
  assert.deepEqual(over.operations.map((o) => o.path), ["/a"]);
  const writeOnly = parseOpenApi({ openapi: "3.0.0", paths: { "/w": { servers: [{ url: "https://write.example.com" }], post: {} }, "/r": { get: { servers: [{ url: "https://read.example.com" }] } } } }, "https://docs.example.com/o.json");
  assert.equal(writeOnly.baseUrl, "https://read.example.com/");
  assert.deepEqual(writeOnly.operations.map((o) => o.path), ["/r"]);
  const slash = parseOpenApi({ openapi: "3.0.0", servers: [{ url: "https://x.example.com/v1/" }], paths: { "/s": { get: { servers: [{ url: "https://x.example.com/v1" }] } } } }, null);
  assert.deepEqual(slash.operations.map((o) => o.path), ["/s"]);
});
