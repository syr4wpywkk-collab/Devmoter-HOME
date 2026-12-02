import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { RuntimeConfig } from "./config.ts";
import { makeSpawnRunner, type CommandRunner } from "./systemd.ts";

export interface ServiceTokenBinding {
  id: "home" | "fast" | "base" | "devagent" | "home-agent-gateway";
  principal: string;
  signIn: boolean;
  fileName: string;
}

export const SERVICE_TOKEN_BINDINGS: readonly ServiceTokenBinding[] = [
  { id: "home", principal: "service:home", signIn: false, fileName: "home.token" },
  { id: "fast", principal: "agent:fast-codex", signIn: false, fileName: "fast.token" },
  { id: "base", principal: "service:base", signIn: false, fileName: "base.token" },
  { id: "devagent", principal: "service:devagent", signIn: false, fileName: "devagent.token" },
  { id: "home-agent-gateway", principal: "service:home-agent-gateway", signIn: false, fileName: "home-agent-gateway.token" }
] as const;

const TOKEN_PATTERN = /^dsasvc_[0-9a-f]{64}$/;
const TOKEN_SECRET_PATTERN = /dsasvc_[0-9a-f]{64}/g;

export interface ServiceTokenPaths {
  securityDir: string;
  securityBin: string;
  tokenDir: string;
}

export type ServiceTokenState = "kept" | "issued" | "skipped" | "failed";

export interface ServiceTokenResult {
  id: ServiceTokenBinding["id"];
  principal: string;
  path: string;
  state: ServiceTokenState;
  detail?: string;
}

interface TokenStoreRecord {
  principal?: { kind?: unknown; id?: unknown };
  digest?: unknown;
  sign_in?: unknown;
  revoked_at?: unknown;
}

interface TokenStore {
  tokens?: Record<string, TokenStoreRecord>;
}

function setting(config: RuntimeConfig, key: string): string | undefined {
  const value = config.settings[key]?.value;
  return value && value.length > 0 ? value : undefined;
}

function digest(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function redact(text: string): string {
  return text.replace(TOKEN_SECRET_PATTERN, "dsasvc_[redacted]").replace(/\s+/g, " ").trim().slice(0, 240);
}

function principalParts(principal: string): { kind: string; id: string } | null {
  const at = principal.indexOf(":");
  if (at <= 0 || at === principal.length - 1) return null;
  return { kind: principal.slice(0, at), id: principal.slice(at + 1) };
}

function loadTokenStore(securityDir: string): TokenStore | null {
  const file = path.join(securityDir, "service-tokens.json");
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    return typeof parsed === "object" && parsed !== null ? parsed as TokenStore : null;
  } catch {
    return null;
  }
}

function activeTokenRecord(store: TokenStore | null, token: string, principalName: string): { id: string; signIn: boolean } | null {
  if (!store?.tokens) return null;
  const wanted = principalParts(principalName);
  if (!wanted) return null;
  const hash = digest(token);
  for (const [id, record] of Object.entries(store.tokens)) {
    if (
      record.digest === hash &&
      record.revoked_at == null &&
      typeof record.principal === "object" && record.principal !== null &&
      record.principal.kind === wanted.kind &&
      record.principal.id === wanted.id
    ) return { id, signIn: Boolean(record.sign_in) };
  }
  return null;
}

function readExistingToken(file: string): string | null {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile()) return null;
    const token = readFileSync(file, "utf8").trim();
    return TOKEN_PATTERN.test(token) ? token : null;
  } catch {
    return null;
  }
}

function privateFile(file: string): boolean {
  try {
    return (statSync(file).mode & 0o077) === 0;
  } catch {
    return false;
  }
}

function writeTokenAtomically(file: string, token: string): void {
  const directory = path.dirname(file);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  const temporary = path.join(directory, `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  try {
    writeFileSync(temporary, `${token}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    chmodSync(temporary, 0o600);
    renameSync(temporary, file);
  } finally {
    try {
      if (existsSync(temporary) && lstatSync(temporary).isFile()) {
        writeFileSync(temporary, "");
        unlinkSync(temporary);
      }
    } catch {
    }
  }
}

/** Paths shared by the renderer and the provisioning code. The token files never go into git or logs. */
export function serviceTokenPaths(config: RuntimeConfig, processEnv: NodeJS.ProcessEnv = process.env): ServiceTokenPaths {
  const home = processEnv.HOME || homedir();
  const dataHome = processEnv.XDG_DATA_HOME || path.join(home, ".local", "share");
  const securityDir = setting(config, "DEVMOTER_SECURITY_DIR") ?? path.join(home, ".devmoter", "security");
  const securityBinDir = setting(config, "DEVMOTER_SECURITY_BIN_DIR") ?? path.join(dataHome, "devmoter-home", "bin");
  return {
    securityDir,
    securityBin: path.join(securityBinDir, "devmoter-security"),
    tokenDir: path.join(path.dirname(config.envFile), "service-tokens")
  };
}

export function serviceTokenFile(config: RuntimeConfig, id: ServiceTokenBinding["id"], processEnv: NodeJS.ProcessEnv = process.env): string {
  const binding = SERVICE_TOKEN_BINDINGS.find((candidate) => candidate.id === id);
  if (!binding) throw new Error(`unknown service token binding ${id}`);
  return path.join(serviceTokenPaths(config, processEnv).tokenDir, binding.fileName);
}

export function scopedServiceTokenBindings(config: RuntimeConfig): ServiceTokenBinding[] {
  const fastSignIn = Boolean(config.settings.DEVMOTER_SECURITY_AGENT_SIGN_IN_USER?.value.trim());
  const sso = config.settings.DEVMOTER_HOME_AGENT_SSO?.value.trim() === "1" && config.modules.agent.enabled.value && config.security.enabled.value && config.home.auth.value === "required" && /^[A-Za-z0-9._-]{1,64}$/.test(config.settings.DEVMOTER_SECURITY_AGENT_SIGN_IN_USER?.value ?? "");
  return SERVICE_TOKEN_BINDINGS.filter(binding => binding.id !== "home-agent-gateway" || sso).map((binding) => binding.id === "fast" ? { ...binding, signIn: fastSignIn } : binding);
}

export function bindingsForRuntime(config: RuntimeConfig): ServiceTokenBinding[] {
  return scopedServiceTokenBindings(config).filter((binding) =>
    binding.id === "home" ||
    (binding.id === "fast" && config.modules.fast.enabled.value) ||
    (binding.id === "base" && config.modules.base.enabled.value) ||
    (binding.id === "devagent" && config.modules.agent.enabled.value) ||
    binding.id === "home-agent-gateway"
  );
}

export interface ProvisionServiceTokensOptions {
  config: RuntimeConfig;
  processEnv?: NodeJS.ProcessEnv;
  runner?: CommandRunner;
  bindings?: readonly ServiceTokenBinding[];
}

/**
 * Reuses active, exactly scoped credentials and issues replacements only when
 * the local file or the Security Agent store no longer proves that binding.
 * The returned results contain metadata only, never token values.
 */
export function provisionServiceTokens(options: ProvisionServiceTokensOptions): ServiceTokenResult[] {
  const processEnv = options.processEnv ?? process.env;
  const paths = serviceTokenPaths(options.config, processEnv);
  const bindings = options.bindings ?? bindingsForRuntime(options.config);
  const runner = options.runner ?? makeSpawnRunner({ ...processEnv, DEVMOTER_SECURITY_DIR: paths.securityDir });
  const results: ServiceTokenResult[] = [];

  for (const binding of bindings) {
    const file = path.join(paths.tokenDir, binding.fileName);
    const base = { id: binding.id, principal: binding.principal, path: file };
    if (!existsSync(paths.securityBin)) {
      results.push({ ...base, state: "skipped", detail: `Security Agent binary is not installed at ${paths.securityBin}` });
      continue;
    }

    const store = loadTokenStore(paths.securityDir);
    const existing = readExistingToken(file);
    const predecessor = existing ? activeTokenRecord(store, existing, binding.principal) : null;
    if (predecessor && predecessor.signIn === binding.signIn) {
      if (!privateFile(file)) {
        try {
          chmodSync(file, 0o600);
        } catch (error) {
          results.push({ ...base, state: "failed", detail: `token file permissions could not be repaired: ${redact(String(error))}` });
          continue;
        }
      }
      results.push({ ...base, state: "kept" });
      continue;
    }

    const args = ["service", "issue", "--principal", binding.principal];
    if (binding.signIn) args.push("--sign-in");
    const issued = runner(paths.securityBin, args);
    const token = issued.stdout.trim();
    if (issued.status !== 0 || !TOKEN_PATTERN.test(token)) {
      const reason = redact(issued.stderr || issued.stdout || issued.error?.message || `service issue exited with ${issued.status}`);
      results.push({ ...base, state: "failed", detail: reason || "service token issuance failed" });
      continue;
    }
    try {
      writeTokenAtomically(file, token);
      let detail: string | undefined;
      if (predecessor) {
        const revoked = runner(paths.securityBin, ["service", "revoke", "--id", predecessor.id]);
        if (revoked.status !== 0) detail = `predecessor revocation failed: ${redact(revoked.stderr || revoked.stdout || `service revoke exited with ${revoked.status}`)}`;
      }
      results.push({ ...base, state: "issued", ...(detail ? { detail } : {}) });
    } catch (error) {
      results.push({ ...base, state: "failed", detail: `token file could not be written: ${redact(String(error))}` });
    }
  }
  return results;
}
