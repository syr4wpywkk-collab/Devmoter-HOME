import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { assertManagedBaseEndpoint, checkManagedBaseEndpoint, ensureBaseConfig, provisionFastBaseHistory } from "../src/base-setup.ts";

const repoRoot = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));

async function tempdir(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), "devmoter-base-setup-"));
}

test("ensureBaseConfig creates a complete private config with the shared data store enabled", async () => {
  const dir = await tempdir();
  try {
    const configFile = path.join(dir, "config", "base.config.json");
    const dataDir = path.join(dir, "data");
    const result = await ensureBaseConfig({ configFile, dataDir, port: 8796 });
    assert.equal(result.created, true);
    assert.equal(result.migrated, false);
    const config = JSON.parse(await readFile(configFile, "utf8"));
    assert.deepEqual(config.data, { file: path.join(dataDir, "shared.sqlite"), backupDir: path.join(dataDir, "backups") });
    assert.equal(config.server.port, 8796);
    assert.equal(config.databases[0].name, "app");
    assert.equal((await stat(configFile)).mode & 0o777, 0o600);
    assert.equal((await stat(path.dirname(configFile))).mode & 0o777, 0o700);
    assert.equal((await stat(dataDir)).mode & 0o777, 0o700);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ensureBaseConfig additively migrates an existing config without touching existing data", async () => {
  const dir = await tempdir();
  try {
    const configDir = path.join(dir, "config");
    const dataDir = path.join(dir, "data");
    await import("node:fs/promises").then(({ mkdir }) => mkdir(configDir, { recursive: true }));
    const configFile = path.join(configDir, "base.config.json");
    const existingStore = path.join(dataDir, "shared.sqlite");
    await import("node:fs/promises").then(({ mkdir }) => mkdir(dataDir, { recursive: true }));
    await writeFile(existingStore, "existing sqlite bytes");
    await writeFile(configFile, JSON.stringify({
      server: { host: "127.0.0.1", port: 8901 },
      databases: [{ name: "app", engine: "sqlite", file: path.join(dataDir, "app.sqlite") }],
      auth: { keysFile: path.join(dataDir, "api-keys.json") },
      audit: { file: path.join(dataDir, "audit.log") },
      customFutureSetting: { preserved: true }
    }));
    const result = await ensureBaseConfig({ configFile, dataDir, port: 8796 });
    assert.equal(result.created, false);
    assert.equal(result.migrated, true);
    const migrated = JSON.parse(await readFile(configFile, "utf8"));
    assert.equal(migrated.server.port, 8901, "the existing port is preserved");
    assert.deepEqual(migrated.customFutureSetting, { preserved: true });
    assert.deepEqual(migrated.data, { file: path.join(dataDir, "shared.sqlite"), backupDir: path.join(dataDir, "backups") });
    assert.equal(await readFile(existingStore, "utf8"), "existing sqlite bytes");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ensureBaseConfig neither rewrites nor silently replaces an existing data setting", async () => {
  const dir = await tempdir();
  try {
    const configDir = path.join(dir, "config");
    const dataDir = path.join(dir, "data");
    await import("node:fs/promises").then(({ mkdir }) => mkdir(configDir, { recursive: true }));
    const configFile = path.join(configDir, "base.config.json");
    const text = `{"data":{"file":"${path.join(dataDir, "shared.sqlite")}","backupDir":"${path.join(dataDir, "backups")}"}}`;
    await writeFile(configFile, text);
    const result = await ensureBaseConfig({ configFile, dataDir, port: 8796 });
    assert.equal(result.migrated, false);
    assert.equal(await readFile(configFile, "utf8"), text);

    await writeFile(configFile, JSON.stringify({ data: { file: "" } }));
    await assert.rejects(ensureBaseConfig({ configFile, dataDir, port: 8796 }), /invalid "data" setting/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("provisionFastBaseHistory creates and reuses one dedicated FAST credential in a private env file", async () => {
  const dir = await tempdir();
  try {
    const configFile = path.join(dir, "config", "base.config.json");
    const dataDir = path.join(dir, "data");
    const envFile = path.join(dir, "config", "fast-base.env");
    await ensureBaseConfig({ configFile, dataDir, port: 8796 });

    const first = await provisionFastBaseHistory({ repoRoot, configFile, envFile, basePort: 8796 });
    assert.equal(first.keyCreated, true);
    assert.equal(first.database, "app");
    const firstText = await readFile(envFile, "utf8");
    assert.match(firstText, /DEVMOTER_BASE_URL=http:\/\/127\.0\.0\.1:8796/);
    assert.match(firstText, /DEVMOTER_BASE_DATABASE=app/);
    const key = firstText.match(/^DEVMOTER_BASE_API_KEY=(dmb_[0-9a-f]{12}_[A-Za-z0-9_-]{43})$/m)?.[1];
    assert.ok(key);
    assert.equal((await stat(envFile)).mode & 0o777, 0o600);

    const keys = JSON.parse(await readFile(path.join(dataDir, "api-keys.json"), "utf8")).keys;
    assert.equal(keys.length, 1);
    const [, id, secret] = key.match(/^dmb_([0-9a-f]{12})_([A-Za-z0-9_-]{43})$/) ?? [];
    assert.equal(keys[0].id, id);
    assert.equal(keys[0].hash, createHash("sha256").update(String(secret), "utf8").digest("hex"));
    assert.notEqual(keys[0].hash, secret);

    const second = await provisionFastBaseHistory({ repoRoot, configFile, envFile, basePort: 8796 });
    assert.equal(second.keyCreated, false);
    assert.equal(second.keyReused, true);
    assert.equal(JSON.parse(await readFile(path.join(dataDir, "api-keys.json"), "utf8")).keys.length, 1);
    assert.equal((await readFile(envFile, "utf8")).match(/^DEVMOTER_BASE_API_KEY=(.+)$/m)?.[1], key);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("provisionFastBaseHistory uses the first writable SQLite database when app is absent", async () => {
  const dir = await tempdir();
  try {
    const configFile = path.join(dir, "config", "base.config.json");
    const dataDir = path.join(dir, "data");
    const envFile = path.join(dir, "config", "fast-base.env");
    await ensureBaseConfig({ configFile, dataDir, port: 8796 });
    const config = JSON.parse(await readFile(configFile, "utf8"));
    config.databases = [
      { name: "archive", engine: "sqlite", file: path.join(dataDir, "archive.sqlite"), readOnly: true },
      { name: "fastdb", engine: "sqlite", file: path.join(dataDir, "fast.sqlite") }
    ];
    await writeFile(configFile, JSON.stringify(config));
    await chmod(configFile, 0o600);
    const result = await provisionFastBaseHistory({ repoRoot, configFile, envFile, basePort: 8796 });
    assert.equal(result.database, "fastdb");
    assert.match(await readFile(envFile, "utf8"), /DEVMOTER_BASE_DATABASE=fastdb/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


test("managed BASE refuses mismatched listeners instead of rewriting existing configuration", async () => {
  const dir = await tempdir();
  try {
    const configFile = path.join(dir, "base.config.json");
    const dataDir = path.join(dir, "data");
    const envFile = path.join(dir, "fast-base.env");
    const existing = JSON.stringify({ server: { host: "127.0.0.1", port: 8901 }, auth: { keysFile: path.join(dir, "keys.json") } });
    await writeFile(configFile, existing);
    await assert.rejects(checkManagedBaseEndpoint(configFile, 8796), /does not match/);
    await assert.rejects(provisionFastBaseHistory({ repoRoot, configFile, envFile, basePort: 8796 }), /does not match/);
    assert.equal(await readFile(configFile, "utf8"), existing);
    await assert.rejects(stat(envFile), { code: "ENOENT" });
    await checkManagedBaseEndpoint(configFile, 8901);
    assert.doesNotThrow(() => assertManagedBaseEndpoint({ server: { host: "localhost", port: 8796 } }, 8796));
    assert.doesNotThrow(() => assertManagedBaseEndpoint({}, 8787));
    for (const host of ["::1", "127.0.0.2", "0.0.0.0"]) {
      assert.throws(() => assertManagedBaseEndpoint({ server: { host, port: 8796 } }, 8796), /does not match/);
    }
    assert.throws(() => assertManagedBaseEndpoint({}, 8796), /does not match/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
