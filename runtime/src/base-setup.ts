// Local module-setup helpers for BASE's shared data store and FAST's dedicated
// sign-in-history credential. The shell installer owns module discovery; this
// file owns the parts that must handle JSON and secrets without shell expansion.

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { parseEnvText } from "./config.ts";

const execFileAsync = promisify(execFile);
const KEY_PATTERN = /^dmb_([0-9a-f]{12})_[A-Za-z0-9_-]{43}$/;
const DATABASE_NAME = /^[a-z][a-z0-9_-]{0,62}$/;

export interface EnsureBaseConfigOptions {
  configFile: string;
  dataDir: string;
  port: number;
}

export interface EnsureBaseConfigResult {
  created: boolean;
  migrated: boolean;
  configFile: string;
  dataFile: string;
  backupDir: string;
}

export interface ProvisionFastBaseHistoryOptions {
  repoRoot: string;
  configFile: string;
  envFile: string;
  basePort: number;
}

export interface ProvisionFastBaseHistoryResult {
  envFile: string;
  database: string;
  keyCreated: boolean;
  keyReused: boolean;
}

class SetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SetupError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkedPort(port: number): number {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new SetupError("BASE port must be a whole number between 1 and 65535");
  return port;
}

function checkedPath(value: string, label: string): string {
  if (typeof value !== "string" || value === "" || value.includes("\0") || !path.isAbsolute(value)) throw new SetupError(`${label} must be an absolute path`);
  return path.resolve(value);
}

/** Managed HOME and FAST clients use the fixed IPv4 loopback endpoint.
 * Preserve existing configuration; require explicit operator reconciliation. */
export function assertManagedBaseEndpoint(config: unknown, expectedPort: number): void {
  const port = checkedPort(expectedPort);
  if (!isRecord(config)) throw new SetupError("BASE configuration must be a JSON object");
  const server = config.server ?? {};
  if (!isRecord(server)) throw new SetupError("BASE server setting must be an object");
  const host = server.host ?? "127.0.0.1";
  const actualPort = server.port ?? 8787; // BASE's standalone default
  if ((host !== "127.0.0.1" && host !== "localhost") || actualPort !== port) {
    throw new SetupError("BASE listener does not match the managed IPv4 loopback endpoint. Reconcile server.host/server.port and DEVMOTER_BASE_PORT explicitly; configuration was not rewritten.");
  }
}

export async function checkManagedBaseEndpoint(configFile: string, expectedPort: number): Promise<void> {
  const file = checkedPath(configFile, "the BASE configuration file");
  const info = await lstat(file);
  if (info.isSymbolicLink() || !info.isFile()) throw new SetupError("BASE configuration must be a regular file");
  let value: unknown;
  try { value = JSON.parse(await readFile(file, "utf8")); }
  catch { throw new SetupError("BASE configuration cannot be read as JSON"); }
  assertManagedBaseEndpoint(value, expectedPort);
}

async function privateDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
}

async function writeFileAtomic(file: string, text: string): Promise<void> {
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(temporary, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await chmod(temporary, 0o600);
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

function baseConfig(dataDir: string, port: number): Record<string, unknown> {
  return {
    server: { host: "127.0.0.1", port },
    databases: [
      { name: "app", engine: "sqlite", file: path.join(dataDir, "app.sqlite") }
    ],
    auth: { keysFile: path.join(dataDir, "api-keys.json") },
    audit: { file: path.join(dataDir, "audit.log") },
    data: { file: path.join(dataDir, "shared.sqlite"), backupDir: path.join(dataDir, "backups") }
  };
}

function validateDataSetting(value: unknown): void {
  if (!isRecord(value) || typeof value.file !== "string" || value.file === "" || typeof value.backupDir !== "string" || value.backupDir === "") {
    throw new SetupError('the existing BASE configuration has an invalid "data" setting; fix it manually rather than replacing it');
  }
}

/**
 * Creates the default BASE configuration or additively migrates an existing one.
 * Existing databases, keys, audit settings and the shared SQLite file are never
 * rewritten; only a missing top-level `data` object is added.
 */
export async function ensureBaseConfig(options: EnsureBaseConfigOptions): Promise<EnsureBaseConfigResult> {
  const configFile = checkedPath(options.configFile, "the BASE configuration file");
  const dataDir = checkedPath(options.dataDir, "the BASE data directory");
  const port = checkedPort(options.port);
  const dataFile = path.join(dataDir, "shared.sqlite");
  const backupDir = path.join(dataDir, "backups");

  await privateDirectory(path.dirname(configFile));
  await privateDirectory(dataDir);

  const existing = await lstat(configFile).catch((error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? null : Promise.reject(error)));
  if (existing === null) {
    await writeFileAtomic(configFile, `${JSON.stringify(baseConfig(dataDir, port), null, 2)}\n`);
    return { created: true, migrated: false, configFile, dataFile, backupDir };
  }
  if (existing.isSymbolicLink() || !existing.isFile()) throw new SetupError("the BASE configuration path is not a regular file");

  let value: unknown;
  try {
    value = JSON.parse(await readFile(configFile, "utf8"));
  } catch {
    throw new SetupError("the existing BASE configuration is not valid JSON; fix it manually rather than replacing it");
  }
  if (!isRecord(value)) throw new SetupError("the existing BASE configuration is not a JSON object; fix it manually rather than replacing it");
  if (value.data !== undefined) {
    validateDataSetting(value.data);
    return { created: false, migrated: false, configFile, dataFile, backupDir };
  }

  value.data = { file: dataFile, backupDir };
  await writeFileAtomic(configFile, `${JSON.stringify(value, null, 2)}\n`);
  await chmod(configFile, 0o600);
  return { created: false, migrated: true, configFile, dataFile, backupDir };
}

async function runBaseKeys(repoRoot: string, configFile: string, args: readonly string[]): Promise<string> {
  const result = await execFileAsync(
    process.execPath,
    [path.join(repoRoot, "modules/base/src/cli/keys.ts"), ...args],
    {
      cwd: path.join(repoRoot, "modules/base"),
      env: { ...process.env, DEVMOTER_BASE_CONFIG: configFile },
      encoding: "utf8",
      maxBuffer: 1024 * 1024
    }
  );
  return result.stdout;
}

function keyId(key: string): string | null {
  return KEY_PATTERN.exec(key)?.[1] ?? null;
}

function activeKeyId(listOutput: string, id: string): boolean {
  return listOutput.split(/\r?\n/).some((line) => new RegExp(`^${id}\\s+active\\s`).test(line));
}

function writableSqliteDatabases(config: unknown): string[] {
  if (!isRecord(config) || !Array.isArray(config.databases)) return [];
  return config.databases.flatMap((entry) => {
    if (!isRecord(entry) || entry.engine !== "sqlite" || entry.readOnly === true) return [];
    return typeof entry.name === "string" && DATABASE_NAME.test(entry.name) ? [entry.name] : [];
  });
}

/**
 * Creates or reuses the dedicated FAST history credential and writes it only to
 * FAST's private environment file. BASE API keys do not have per-key scopes yet;
 * dedicating this key to FAST is the narrowest arrangement supported by the
 * existing key system without adding a new authorization feature.
 */
export async function provisionFastBaseHistory(options: ProvisionFastBaseHistoryOptions): Promise<ProvisionFastBaseHistoryResult> {
  const repoRoot = checkedPath(options.repoRoot, "the repository root");
  const configFile = checkedPath(options.configFile, "the BASE configuration file");
  const envFile = checkedPath(options.envFile, "the FAST BASE environment file");
  const basePort = checkedPort(options.basePort);

  let config: unknown;
  try {
    config = JSON.parse(await readFile(configFile, "utf8"));
  } catch {
    throw new SetupError("the BASE configuration cannot be read as JSON");
  }
  if (!isRecord(config) || !isRecord(config.auth) || typeof config.auth.keysFile !== "string" || config.auth.keysFile === "") {
    throw new SetupError('BASE API-key authentication is not configured; FAST history was not wired');
  }
  assertManagedBaseEndpoint(config, basePort);
  const databases = writableSqliteDatabases(config);
  if (databases.length === 0) throw new SetupError("BASE has no writable SQLite database for FAST sign-in history");

  const currentText = await readFile(envFile, "utf8").catch((error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? "" : Promise.reject(error)));
  const current = parseEnvText(currentText).values;
  let key = typeof current.DEVMOTER_BASE_API_KEY === "string" && KEY_PATTERN.test(current.DEVMOTER_BASE_API_KEY) ? current.DEVMOTER_BASE_API_KEY : "";
  let keyCreated = false;

  if (key) {
    const id = keyId(key);
    const list = await runBaseKeys(repoRoot, configFile, ["list"]);
    if (!id || !activeKeyId(list, id)) key = "";
  }
  if (!key) {
    const created = await runBaseKeys(repoRoot, configFile, ["create", "devmoter-fast-history"]);
    key = created.trim().split(/\r?\n/).at(-1) ?? "";
    if (!KEY_PATTERN.test(key)) throw new SetupError("BASE did not return a usable FAST history key");
    keyCreated = true;
  }

  const configuredDatabase = typeof current.DEVMOTER_BASE_DATABASE === "string" ? current.DEVMOTER_BASE_DATABASE : "";
  const database = databases.includes(configuredDatabase) ? configuredDatabase : databases[0];
  if (!database) throw new SetupError("BASE has no writable SQLite database for FAST sign-in history");

  await privateDirectory(path.dirname(envFile));
  await writeFileAtomic(envFile, [
    "# Dedicated DevMoter BASE credential for FAST sign-in history.",
    "# Generated by scripts/setup-modules.sh; do not copy it into the shared non-secret env file.",
    `DEVMOTER_BASE_URL=http://127.0.0.1:${basePort}`,
    `DEVMOTER_BASE_API_KEY=${key}`,
    `DEVMOTER_BASE_DATABASE=${database}`,
    ""
  ].join("\n"));

  return { envFile, database, keyCreated, keyReused: !keyCreated };
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  try {
    if (command === "ensure-config" && args.length === 3) {
      const [configFile, dataDir, rawPort] = args as [string, string, string];
      const result = await ensureBaseConfig({ configFile, dataDir, port: Number(rawPort) });
      process.stdout.write(`BASE configuration ${result.created ? "created" : result.migrated ? "migrated" : "already complete"}; shared data store: ${result.dataFile}\n`);
      return;
    }
    if (command === "check-endpoint" && args.length === 2) {
      await checkManagedBaseEndpoint(args[0]!, Number(args[1]));
      return;
    }
    if (command === "provision-fast-history" && args.length === 4) {
      const [repoRoot, configFile, envFile, rawPort] = args as [string, string, string, string];
      const result = await provisionFastBaseHistory({ repoRoot, configFile, envFile, basePort: Number(rawPort) });
      process.stdout.write(`FAST BASE history credential ${result.keyCreated ? "created" : "reused"} for database ${result.database}\n`);
      return;
    }
    process.stderr.write("usage: node runtime/src/base-setup.ts ensure-config <config-file> <data-dir> <port> | check-endpoint <config-file> <port> | provision-fast-history <repo-root> <config-file> <env-file> <port>\n");
    process.exitCode = 2;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
