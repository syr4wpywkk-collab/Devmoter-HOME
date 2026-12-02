import { readFile, stat } from "node:fs/promises";
import { connect } from "node:net";
import path from "node:path";
import type { ModuleStatusReport } from "@devmoter/contracts";
import type { ModuleDefinition, VersionSource } from "@devmoter/module-registry";
import { parseLoopbackUrl } from "./loopback.ts";

const VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/;
const MAX_HEALTH_BYTES = 64 * 1024;

export type Fetcher = (url: URL, init: { signal: AbortSignal; redirect: "manual"; headers: Record<string, string> }) => Promise<Response>;

export interface StatusContext {
  root: string;
  env: NodeJS.ProcessEnv;
  fetch?: Fetcher;
  timeoutMs?: number;
  /** Whether something accepts TCP connections at the URL; used to tell a slow health check from a dead process. */
  reachable?: (url: URL) => Promise<boolean>;
  now?: () => Date;
  /** Internal callback: version reported by the runtime, never the checkout fallback. */
  onRuntimeVersion?: (version: string) => void;
}

export function isListening(url: URL, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: url.hostname.replace(/^\[(.*)\]$/, "$1"), port: Number(url.port || (url.protocol === "https:" ? 443 : 80)) });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

function cleanVersion(value: unknown): string | null {
  return typeof value === "string" && VERSION_PATTERN.test(value) ? value : null;
}

export function parseCargoWorkspaceVersion(toml: string): string | null {
  let inSection = false;
  for (const raw of toml.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      inSection = line === "[workspace.package]";
      continue;
    }
    const match = inSection ? /^version\s*=\s*"([^"]+)"/.exec(line) : null;
    if (match) return cleanVersion(match[1]);
  }
  return null;
}

async function readManifestVersion(moduleDir: string, source: VersionSource): Promise<string | null> {
  const file = path.join(moduleDir, source.file);
  if (path.relative(moduleDir, file).startsWith("..")) return null;
  try {
    const text = await readFile(file, "utf8");
    if (source.type === "package-json") return cleanVersion((JSON.parse(text) as { version?: unknown }).version);
    return parseCargoWorkspaceVersion(text);
  } catch {
    return null;
  }
}

async function isDirectory(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isDirectory();
  } catch {
    return false;
  }
}

export async function readCapped(response: Response, maxBytes = MAX_HEALTH_BYTES): Promise<string | null> {
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > maxBytes || !response.body) {
    await response.body?.cancel();
    return declared > maxBytes ? null : "";
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function errorCode(error: unknown): string | undefined {
  const cause = (error as { cause?: { code?: string } })?.cause;
  return cause?.code ?? (error as { code?: string })?.code;
}

// This is a browser navigation target only. Never fetch or proxy it from HOME.
export function configuredNativeWorkspace(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password &&
      url.pathname === "/" && !url.search && !url.hash &&
      /^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/i.test(url.hostname)
      ? url.href : undefined;
  } catch { return undefined; }
}

export async function resolveModuleStatus(definition: ModuleDefinition, context: StatusContext): Promise<ModuleStatusReport> {
  const checkedAt = (context.now?.() ?? new Date()).toISOString();
  const report = (partial: Omit<ModuleStatusReport, "id" | "checkedAt" | "openUrl"> & { openUrl?: string | null }): ModuleStatusReport => ({
    id: definition.id,
    checkedAt,
    openUrl: null,
    ...partial
  });

  const moduleDir = path.join(context.root, definition.directory);
  if (!(await isDirectory(moduleDir))) return report({ state: "not-integrated", reason: "not-in-checkout", version: null });

  const manifestVersion = definition.versionSource ? await readManifestVersion(moduleDir, definition.versionSource) : null;
  if (definition.kind === "sources-only") return report({ state: "not-integrated", reason: "sources-only", version: manifestVersion });
  if (definition.kind === "library") return report({ state: "unavailable", reason: "no-runtime", version: manifestVersion });
  if (!definition.health) return report({ state: "unavailable", reason: "endpoint-not-configured", version: manifestVersion });

  const configured = context.env[definition.health.urlEnv];
  if (!configured) return report({ state: "unavailable", reason: "endpoint-not-configured", version: manifestVersion });
  const base = parseLoopbackUrl(configured);
  if (!base) return report({ state: "error", reason: "endpoint-rejected", version: manifestVersion });

  const target = new URL(definition.health.path, base);
  const openPath = definition.health.openPath;
  const openUrl = openPath?.startsWith("/") && !openPath.startsWith("//") ? new URL(openPath, base.origin).href : null;
  const nativeWorkspaceUrl = definition.id === "fast" ? configuredNativeWorkspace(context.env.DEVMOTER_HOME_FAST_FULL_URL) : undefined;
  const nativeWorkspace = nativeWorkspaceUrl ? { nativeWorkspaceUrl } : {};
  const fetcher: Fetcher = context.fetch ?? ((url, init) => fetch(url, init));
  try {
    const response = await fetcher(target, {
      signal: AbortSignal.timeout(definition.health.timeoutMs ?? context.timeoutMs ?? 1500),
      redirect: "manual",
      headers: { accept: "application/json" }
    });
    if (response.status === 401 || response.status === 403) {
      return report({ state: "running", reason: "auth-required", version: manifestVersion, openUrl, ...nativeWorkspace });
    }
    if (!response.ok) return report({ state: "error", reason: "bad-response", version: manifestVersion });
    const body = await readCapped(response);
    let reported: string | null = null;
    if (body !== null && definition.health.versionField) {
      try {
        reported = cleanVersion((JSON.parse(body) as Record<string, unknown>)[definition.health.versionField]);
      } catch {
        return report({ state: "error", reason: "bad-response", version: manifestVersion });
      }
    }
    if (reported !== null) context.onRuntimeVersion?.(reported);
    return report({ state: "running", reason: "healthy", version: reported ?? manifestVersion, openUrl, ...nativeWorkspace });
  } catch (error) {
    const code = errorCode(error);
    if (code === "ECONNREFUSED") return report({ state: "stopped", reason: "connection-refused", version: manifestVersion });
    if ((error as Error)?.name === "TimeoutError" || code === "UND_ERR_CONNECT_TIMEOUT") {
      if (await (context.reachable ?? isListening)(base)) {
        return report({ state: "running", reason: "health-slow", version: manifestVersion, openUrl, ...nativeWorkspace });
      }
      return report({ state: "error", reason: "timeout", version: manifestVersion });
    }
    return report({ state: "error", reason: "probe-failed", version: manifestVersion });
  }
}
