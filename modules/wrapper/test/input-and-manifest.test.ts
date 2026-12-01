import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCreateAppInput, InputError } from "../src/input.ts";
import { validateManifest, permissionEscalations, type ApplicationManifest } from "../../../packages/wrapper-contracts/src/index.ts";
import { makeService, mockServer, siteHandler } from "./helpers.ts";
import { manifestHash } from "../src/manifest/create.ts";

test("input: accepts a URL and normalizes it", () => {
  const input = parseCreateAppInput({ name: " Notes ", url: "https://example.com/app#frag", platforms: ["pwa", "tauri"] });
  assert.equal(input.name, "Notes");
  assert.equal(input.url, "https://example.com/app");
  assert.deepEqual(input.platforms, ["pwa", "tauri"]);
  assert.equal(input.allowPrivateNetwork, false);
});

test("input: accepts BASE database candidates as explicit choices", () => {
  for (const database of ["postgresql", "duckdb", "valkey"] as const) {
    const input = parseCreateAppInput({ name: "DB design", requirements: "database design", database });
    assert.equal(input.database, database);
  }
  assert.throws(() => parseCreateAppInput({ name: "DB design", requirements: "database design", database: "mysql" }), InputError);
});

test("input: rejects credentials, non-http schemes, unknown platforms and empty requests", () => {
  for (const body of [
    { name: "a", url: "https://user:pass@example.com/" },
    { name: "a", url: "javascript:alert(1)" },
    { name: "a", url: "file:///etc/passwd" },
    { name: "a", url: "https://example.com", platforms: ["ios-store"] },
    { name: "a", url: "https://example.com", mode: "root" },
    { name: "", url: "https://example.com" },
    { name: "only a name" }
  ]) {
    assert.throws(() => parseCreateAppInput(body), InputError, JSON.stringify(body));
  }
});

test("manifest: generated manifest validates and carries the required fields", async () => {
  const site = await mockServer(siteHandler());
  try {
    const service = makeService();
    const { manifest, issues, app } = await service.createApp({ name: "Example App", url: site.url, allowPrivateNetwork: true, platforms: ["pwa", "tauri", "electron"] });
    assert.deepEqual(issues, []);
    assert.equal(manifest.id, "example-app");
    assert.equal(manifest.mode, "simple-wrapper");
    assert.deepEqual(manifest.network.allowedOrigins, [site.origin]);
    assert.equal(manifest.network.exposure, "loopback");
    assert.equal(manifest.deploy.host, "127.0.0.1");
    assert.equal(manifest.backend.framework, "none", "no backend for a plain wrapper");
    assert.equal(manifest.database.engine, "none", "no database for a plain wrapper");
    assert.equal(manifest.security.webviewPrivilegedIpc, false);
    assert.equal(manifest.ui.themeColor, "#336699");
    assert.equal(app.status, "awaiting-approval");
    assert.equal(app.manifestHash, manifestHash(manifest));
    assert.ok(manifest.dependencies.some((d) => d.name === "Tauri 2" && d.license === "MIT OR Apache-2.0"));
  } finally {
    await site.close();
  }
});

test("manifest: unimplemented BASE databases stay visible but block approval", async () => {
  const site = await mockServer(siteHandler());
  try {
    const { manifest, issues } = await makeService().createApp({ name: "Postgres design", url: site.url, allowPrivateNetwork: true, database: "postgresql" });
    assert.equal(manifest.database.engine, "postgresql", "must not silently fall back to sqlite");
    assert.equal(manifest.database.provider, "base");
    assert.ok(issues.some((issue) => issue.path === "database.engine" && /未導入/.test(issue.message)), JSON.stringify(issues));
  } finally {
    await site.close();
  }
});

function baseManifest(): ApplicationManifest {
  return {
    schemaVersion: 1, id: "demo-app", name: "Demo", version: "0.1.0", mode: "simple-wrapper",
    target: { url: "https://example.com/", apiBaseUrl: null, apiSpecUrl: null, operations: [] },
    platforms: ["pwa"], frontend: { framework: "existing-webview" }, backend: { framework: "none", reason: "" },
    database: { engine: "none", provider: "none", reason: "" }, permissions: ["network:allowed-origins"],
    network: { allowedOrigins: ["https://example.com"], exposure: "loopback" }, filesystem: { scope: "none" }, ai: null, secrets: [],
    ui: { themeColor: "#191f1c", backgroundColor: "#191f1c", window: { width: 1200, height: 800 }, splash: false, navigation: true, externalLinks: "open-browser", downloads: "block", shortcuts: [], icon: null },
    build: { method: "static", targets: ["pwa"] }, deploy: { method: "local", host: "127.0.0.1" },
    license: { app: "user", notices: [] }, dependencies: [], security: { sandbox: "required", webviewPrivilegedIpc: false, contentIsUntrusted: true }
  };
}

test("manifest: validation fails closed on unsafe settings", () => {
  assert.deepEqual(validateManifest(baseManifest()), []);
  const cases: [string, (m: ApplicationManifest) => void][] = [
    ["external exposure", (m) => { m.network.exposure = "external"; }],
    ["wildcard origin", (m) => { m.network.allowedOrigins = ["*"]; }],
    ["unknown framework", (m) => { m.frontend.framework = "pake" as never; }],
    ["unknown permission", (m) => { m.permissions.push("shell:exec" as never); }],
    ["privileged IPC", (m) => { (m.security as { webviewPrivilegedIpc: boolean }).webviewPrivilegedIpc = true; }],
    ["secret value instead of ref", (m) => { m.secrets = [{ id: "api", ref: "sk-abcdefghijklmnopqrstuvwxyz123456", purpose: "x" }]; m.permissions.push("secrets:gateway"); }],
    ["secret value hidden in a field", (m) => { m.license.notices = ["token ghp_abcdefghijklmnopqrstuvwxyz0123456789"]; }],
    ["deploy host", (m) => { (m.deploy as { host: string }).host = "0.0.0.0"; }],
    ["database without storage permission", (m) => { m.database = { engine: "sqlite", provider: "wrapper-local", reason: "" }; }]
  ];
  for (const [name, mutate] of cases) {
    const m = structuredClone(baseManifest());
    mutate(m);
    assert.ok(validateManifest(m).length > 0, name);
  }
});

test("manifest: permission additions are detected for re-approval", () => {
  const approved = baseManifest();
  const next = structuredClone(approved);
  next.network.allowedOrigins.push("https://cdn.example.com");
  next.permissions.push("notifications");
  const changes = permissionEscalations(approved, next);
  assert.deepEqual(changes.map((c) => c.kind).sort(), ["origin", "permission"]);
  assert.deepEqual(permissionEscalations(approved, structuredClone(approved)), []);
});

test("slugify: Japanese names get a stable ASCII id", async () => {
  const { slugify } = await import("../src/manifest/create.ts");
  const a = slugify("チームノート", () => false);
  assert.match(a, /^app-[0-9a-f]{6}$/);
  assert.equal(slugify("チームノート", () => false), a);
  assert.equal(slugify("チームノート", (id) => id === a), `${a}-2`);
  assert.equal(slugify("My Notes", () => false), "my-notes");
});


test("manifest: allowing downloads adds the downloads permission", async () => {
  const site = await mockServer(siteHandler());
  try {
    const { manifest, issues } = await makeService().createApp({ name: "Downloads", url: site.url, allowPrivateNetwork: true, ui: { downloads: "allow" } });
    assert.deepEqual(issues, []);
    assert.ok(manifest.permissions.includes("downloads"));
  } finally {
    await site.close();
  }
});
