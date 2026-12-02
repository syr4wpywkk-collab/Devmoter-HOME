import {
  ISOLATING_MEASURES,
  SANDBOX_BACKENDS,
  SANDBOX_ENFORCEMENTS,
  SANDBOX_NETWORK,
  SANDBOX_OUTCOMES,
  SANDBOX_STAGING,
  type HomeSandbox,
  type IsolatedAgent,
  type SandboxBackendStatus,
  type SandboxCheck,
  type SandboxRun,
  type SandboxStatus,
  type SandboxVerification
} from "@devmoter/contracts";
import { parseLoopbackUrl } from "./loopback.ts";
import type { Fetcher } from "./module-status.ts";
import { readCapped, readToken, SECURITY_URL_ENV } from "./security-agent.ts";

const MAX_BACKENDS = 10;
const MAX_CHECKS = 30;
const MAX_RUNS = 50;
// Every active isolating measure must stay visible; the 512 KiB read cap bounds the response.
const MAX_ISOLATED = 1000;
const MAX_TIME_MS = 8.64e15;
const SAFE_TEXT = /[\u0000-\u001f\u007f]/g;

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown, max = 200): string | null => (typeof v === "string" ? v.replace(SAFE_TEXT, " ").slice(0, max) : null);
/** Absent or null is null; anything else must be text, or the field is invalid (undefined). */
const optText = (v: unknown, max = 200): string | null | undefined => (v === undefined || v === null ? null : (text(v, max) ?? undefined));
const oneOf = <T extends string>(values: readonly T[], v: unknown): T | null => ((values as readonly unknown[]).includes(v) ? (v as T) : null);
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
/** Agent RFC 3339 times and defense.json epoch milliseconds, normalized to ISO. */
const iso = (v: unknown): string | null => {
  const ms = typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : typeof v === "string" && RFC3339.test(v) ? Date.parse(v) : NaN;
  return Number.isFinite(ms) && ms <= MAX_TIME_MS ? new Date(ms).toISOString() : null;
};

function parseBackend(v: unknown): SandboxBackendStatus | null {
  if (!isObject(v)) return null;
  const backend = oneOf(SANDBOX_BACKENDS, v.backend);
  const version = optText(v.version, 40);
  const note = optText(v.note);
  if (!backend || typeof v.available !== "boolean" || version === undefined || note === undefined) return null;
  if (v.enforces !== undefined && v.enforces !== null && !Array.isArray(v.enforces)) return null;
  // Unknown values are dropped: the panel never claims more confinement than it understands.
  const enforces = SANDBOX_ENFORCEMENTS.filter((e) => Array.isArray(v.enforces) && v.enforces.includes(e));
  return { backend, available: v.available, version, enforces, note };
}

function parseCheck(v: unknown): SandboxCheck | null {
  if (!isObject(v)) return null;
  const name = text(v.name, 60);
  const detail = optText(v.detail);
  if (!name || typeof v.passed !== "boolean" || detail === undefined) return null;
  return { name, passed: v.passed, detail };
}

function parseVerification(v: unknown): SandboxVerification | null | undefined {
  if (v === undefined || v === null) return null;
  if (!isObject(v) || !Array.isArray(v.checks) || v.checks.length > MAX_CHECKS) return undefined;
  const backend = oneOf(SANDBOX_BACKENDS, v.backend);
  const checkedAt = iso(v.checked_at);
  const checks = v.checks.map(parseCheck);
  const arch = optText(v.arch, 32);
  const os = optText(v.os, 32);
  if (!backend || !checkedAt || typeof v.passed !== "boolean" || checks.some((c) => c === null) || arch === undefined || os === undefined) return undefined;
  // A self-test with no checks proves nothing.
  return { checkedAt, backend, passed: v.passed && checks.length > 0, checks: checks as SandboxCheck[], arch, os };
}

function parseRun(v: unknown): SandboxRun | null {
  if (!isObject(v)) return null;
  const id = text(v.id, 80);
  const agent = optText(v.agent, 120);
  const backend = v.backend === null || v.backend === undefined ? null : (oneOf(SANDBOX_BACKENDS, v.backend) ?? undefined);
  const command = Array.isArray(v.command) && v.command.length <= 64 ? v.command.map((c) => text(c, 200)) : null;
  const startedAt = iso(v.started_at);
  const finishedAt = v.finished_at === undefined || v.finished_at === null ? null : (iso(v.finished_at) ?? undefined);
  const network = oneOf(SANDBOX_NETWORK, v.network ?? "none");
  const outcome = oneOf(SANDBOX_OUTCOMES, v.outcome);
  const exitCode = v.exit_code === undefined || v.exit_code === null ? null : typeof v.exit_code === "number" && Number.isInteger(v.exit_code) ? v.exit_code : undefined;
  const staging = oneOf(SANDBOX_STAGING, v.staging ?? "none");
  const detail = optText(v.detail, 300);
  if (!id || agent === undefined || backend === undefined || !command || command.some((c) => c === null) || !startedAt || finishedAt === undefined || !network || !outcome || exitCode === undefined || !staging || detail === undefined) return null;
  return { id, agent, backend, command: command as string[], startedAt, finishedAt, network, outcome, exitCode, staging, detail };
}

function parseIsolated(v: unknown): IsolatedAgent | null {
  if (!isObject(v)) return null;
  const id = text(v.id, 80);
  const measure = oneOf(ISOLATING_MEASURES, v.measure);
  const target = optText(v.target, 120);
  const reason = text(v.reason, 300);
  const appliedAt = iso(v.applied_at);
  if (!id || !/^[\w.:-]+$/.test(id) || !measure || target === undefined || reason === null || !appliedAt) return null;
  return { id, measure, target, reason, appliedAt };
}

const list = (v: unknown, max: number): unknown[] | null => (Array.isArray(v) && v.length <= max ? v : null);

/** Validates the agent's `/v1/sandbox` JSON. Anything malformed rejects the whole state. */
export function parseSandbox(value: unknown): SandboxStatus | null {
  if (!isObject(value) || value.version !== 1) return null;
  const checkedAt = value.checked_at === undefined || value.checked_at === null ? null : iso(value.checked_at);
  const rawBackends = list(value.backends, MAX_BACKENDS);
  const rawRuns = list(value.runs, MAX_RUNS);
  const rawIsolated = list(value.isolated, MAX_ISOLATED);
  const verification = parseVerification(value.verification);
  if ((value.checked_at != null && !checkedAt) || !rawBackends || !rawRuns || !rawIsolated || verification === undefined) return null;
  const backends = rawBackends.map(parseBackend);
  const runs = rawRuns.map(parseRun);
  const isolated = rawIsolated.map(parseIsolated);
  if (backends.some((b) => b === null) || runs.some((r) => r === null) || isolated.some((i) => i === null)) return null;
  return {
    checkedAt,
    backends: backends as SandboxBackendStatus[],
    verification,
    runs: runs as SandboxRun[],
    isolated: isolated as IsolatedAgent[]
  };
}

/** Reads `/v1/sandbox` from the loopback Security Agent with the owner API token. GET only. */
export async function fetchSandbox(env: NodeJS.ProcessEnv, fetcher: Fetcher = (url, init) => fetch(url, init), timeoutMs = 1500): Promise<HomeSandbox> {
  const configured = env[SECURITY_URL_ENV];
  if (!configured) return { agent: "not-connected" };
  const base = parseLoopbackUrl(configured);
  const token = base ? await readToken(env) : null;
  if (!base || !token) return { agent: "unreachable" };
  try {
    const response = await fetcher(new URL("/v1/sandbox", base), {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "manual",
      headers: { accept: "application/json", authorization: `Bearer ${token}` }
    });
    if (response.status === 503) {
      await response.body?.cancel();
      return { agent: "unreadable" };
    }
    if (!response.ok) {
      await response.body?.cancel();
      return { agent: "unreachable" };
    }
    const body = await readCapped(response);
    const sandbox = body === null ? null : parseSandbox(JSON.parse(body) as unknown);
    return sandbox ? { agent: "connected", sandbox } : { agent: "unreachable" };
  } catch {
    return { agent: "unreachable" };
  }
}
