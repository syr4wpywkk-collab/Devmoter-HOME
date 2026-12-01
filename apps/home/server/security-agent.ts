import {
  BACKUP_SCHEDULES,
  FINDING_SEVERITIES,
  MECHANISM_IDS,
  SCAN_COVERAGES,
  type FindingSeverity,
  type MechanismStatus,
  type RecoveryKeyLifecycle,
  type RecoveryRun,
  type SecurityAgentReport,
  type SecurityFinding,
  type SecurityPosture,
  type SecurityScanSummary
} from "@devmoter/contracts";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { parseLoopbackUrl } from "./loopback.ts";
import type { Fetcher } from "./module-status.ts";

export const SECURITY_URL_ENV = "DEVMOTER_HOME_SECURITY_URL";
export const SECURITY_TOKEN_FILE_ENV = "DEVMOTER_HOME_SECURITY_TOKEN_FILE";
const MAX_POSTURE_BYTES = 512 * 1024;
const MAX_FINDINGS = 50;
const SAFE_TEXT = /[\u0000-\u001f\u007f]/g;

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown, max = 200): string | null => (typeof v === "string" ? v.replace(SAFE_TEXT, " ").slice(0, max) : null);
const count = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);
const oneOf = <T extends string>(values: readonly T[], v: unknown): T | null => ((values as readonly unknown[]).includes(v) ? (v as T) : null);

export function parseFinding(v: unknown): SecurityFinding | null {
  if (!isObject(v)) return null;
  const ruleId = text(v.rule_id, 120);
  const source = text(v.source, 40);
  const severity = oneOf(FINDING_SEVERITIES, v.severity);
  const target = text(v.target, 300);
  const message = text(v.message);
  const fingerprint = text(v.fingerprint, 64);
  if (!ruleId || !source || !severity || target === null || message === null || !fingerprint) return null;
  const line = v.line === undefined || v.line === null ? null : count(v.line);
  return { ruleId, source, severity, target, line, message, fingerprint };
}

const MAX_RECOVERY_KEYS = 20;
const MAX_SUPPRESSED = 1000;
const MAX_TIME_MS = 8.64e15;
const iso = (v: unknown): string | null => {
  const n = count(v);
  return n === null || n > MAX_TIME_MS ? null : new Date(n).toISOString();
};

/** Absent (older agent, never run) is null; present but malformed is undefined. */
function parseRun(v: unknown): RecoveryRun | null | undefined {
  if (v === undefined || v === null) return null;
  const at = isObject(v) ? iso(v.at) : null;
  return at && typeof v === "object" && typeof (v as Json).ok === "boolean" ? { at, ok: (v as Json).ok as boolean } : undefined;
}

function parseKey(v: unknown): RecoveryKeyLifecycle | null {
  if (!isObject(v)) return null;
  const id = text(v.id, 64);
  const createdAt = iso(v.created_at);
  const lastTestedAt = v.last_tested_at === undefined || v.last_tested_at === null ? null : iso(v.last_tested_at);
  if (!id || !createdAt || (v.last_tested_at != null && !lastTestedAt) || typeof v.rotation_due !== "boolean" || typeof v.test_due !== "boolean") return null;
  return {
    id,
    createdAt,
    lastTestedAt,
    rotationDue: v.rotation_due,
    testDue: v.test_due
  };
}

/** Absent (older agent or nothing configured) is null; malformed is undefined. */
function parseBackupProtection(v: unknown): import("@devmoter/contracts").BackupProtection | null | undefined {
  if (v === undefined || v === null) return null;
  if (!isObject(v)) return undefined;
  const repo = v.repo === undefined || v.repo === null ? null : text(v.repo, 500);
  const measuredAt = v.measured_at === undefined || v.measured_at === null ? null : iso(v.measured_at);
  const files = v.files === undefined || v.files === null ? null : count(v.files);
  const bytes = v.bytes === undefined || v.bytes === null ? null : count(v.bytes);
  const databases = count(v.databases ?? 0);
  if (
    !Array.isArray(v.sources) ||
    v.sources.length > 32 ||
    (v.repo != null && !repo) ||
    (v.measured_at != null && !measuredAt) ||
    (v.files != null && files === null) ||
    (v.bytes != null && bytes === null) ||
    databases === null ||
    typeof v.complete !== "boolean"
  ) {
    return undefined;
  }
  const sources = v.sources.map((x) => text(x, 500));
  if (sources.some((x) => x === null)) return undefined;
  return { repo, sources: sources as string[], databases, files, bytes, complete: v.complete, measuredAt };
}

/**
 * Validates the agent's `/v1/posture` JSON into HOME's contract. Anything
 * malformed makes the whole report invalid rather than partially trusted.
 */
export function parseAgentPosture(value: unknown): SecurityAgentReport | null {
  if (!isObject(value) || value.version !== 1) return null;
  const version = text(value.agent_version, 32);
  const audit = isObject(value.audit) ? value.audit : null;
  const recovery = isObject(value.recovery) ? value.recovery : null;
  if (!version || !audit || !recovery || !Array.isArray(value.mechanisms)) return null;
  const auditState = oneOf(["ok", "missing", "broken"] as const, audit.state);
  const events = count(audit.events);
  const keysActive = count(recovery.keys_active);
  if (!auditState || events === null || keysActive === null || typeof recovery.backup_engine !== "boolean") return null;
  const rawKeys = recovery.keys ?? [];
  if (!Array.isArray(rawKeys)) return null;
  const keys = rawKeys.slice(0, MAX_RECOVERY_KEYS).map(parseKey);
  const lastBackup = parseRun(recovery.last_backup);
  const lastRestoreTest = parseRun(recovery.last_restore_test);
  const schedule = recovery.schedule === undefined || recovery.schedule === null ? null : oneOf(BACKUP_SCHEDULES, recovery.schedule);
  const incidentsUnresolved = count(recovery.incidents_unresolved ?? 0);
  const backupProtection = parseBackupProtection(recovery.backup_protection);
  if (
    keys.some((k) => k === null) ||
    lastBackup === undefined ||
    lastRestoreTest === undefined ||
    (recovery.schedule != null && !schedule) ||
    backupProtection === undefined ||
    incidentsUnresolved === null ||
    (recovery.backup_overdue !== undefined && typeof recovery.backup_overdue !== "boolean")
  )
    return null;

  const mechanisms: SecurityAgentReport["mechanisms"] = [];
  for (const m of value.mechanisms) {
    const id = isObject(m) ? oneOf(MECHANISM_IDS, m.id) : null;
    const status = isObject(m) ? oneOf<MechanismStatus>(["available", "core_only", "planned"], m.status) : null;
    if (!id || !status) return null;
    mechanisms.push({ id, status });
  }

  const scans: SecurityScanSummary[] = [];
  const findings: SecurityFinding[] = [];
  const scopeOf = new Map<SecurityFinding, string>();
  // Findings with a disposition in force, by scan target; an older agent sends no list and a malformed entry suppresses nothing.
  const suppressed = new Set(
    (Array.isArray(value.suppressed) ? value.suppressed.slice(0, MAX_SUPPRESSED) : []).flatMap((x) => (isObject(x) && typeof x.target === "string" && typeof x.fingerprint === "string" ? [`${x.target}\0${x.fingerprint}`] : []))
  );
  let scannedAt: string | null = null;
  if (value.last_scan !== undefined && value.last_scan !== null) {
    const last = value.last_scan;
    if (!isObject(last) || !Array.isArray(last.scans) || count(last.generated_at_ms) === null) return null;
    scannedAt = new Date(last.generated_at_ms as number).toISOString();
    for (const s of last.scans) {
      if (!isObject(s) || !Array.isArray(s.findings)) return null;
      const source = text(s.source, 40);
      const target = text(s.target, 300);
      const coverage = oneOf(SCAN_COVERAGES, s.coverage);
      if (!source || target === null || !coverage) return null;
      const parsed = s.findings.map(parseFinding);
      if (parsed.some((f) => f === null)) return null;
      // The agent names suppressed findings by the full target, before it is shortened for display.
      for (const f of parsed as SecurityFinding[]) scopeOf.set(f, s.target as string);
      findings.push(...(parsed as SecurityFinding[]));
      scans.push({ source, target, coverage, findingCount: parsed.length, truncated: s.truncated === true });
    }
  }
  const rank = (s: FindingSeverity) => FINDING_SEVERITIES.indexOf(s);
  const open = findings.filter((f) => !suppressed.has(`${scopeOf.get(f)}\0${f.fingerprint}`));
  open.sort((a, b) => rank(b.severity) - rank(a.severity));
  return {
    version,
    scannedAt,
    scans,
    findings: open.slice(0, MAX_FINDINGS),
    findingTotal: open.length,
    suppressedTotal: findings.length - open.length,
    audit: { state: auditState, events },
    recovery: {
      keysActive,
      backupEngine: recovery.backup_engine,
      keys: keys as RecoveryKeyLifecycle[],
      lastBackup,
      schedule,
      backupOverdue: recovery.backup_overdue === true,
      lastRestoreTest,
      backupProtection,
      incidentsUnresolved
    },
    mechanisms
  };
}

/** "ok" needs full coverage by every scanner, no findings and an intact audit chain. */
export function assess(report: SecurityAgentReport): SecurityPosture["assessment"] {
  if (report.findingTotal > 0 || report.audit.state === "broken" || report.scans.some((s) => s.truncated)) return "attention";
  if (!report.scannedAt || report.scans.length === 0) return "unknown";
  if (report.scans.some((s) => s.coverage !== "scanned") || report.audit.state !== "ok") return "unknown";
  return "ok";
}

export async function readCapped(response: Response, max = MAX_POSTURE_BYTES): Promise<string | null> {
  if (Number(response.headers.get("content-length") ?? 0) > max || !response.body) {
    await response.body?.cancel();
    return null;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The agent's owner-only API token (`devmoter-security serve` creates it). Never sent to the UI. */
export async function readToken(env: NodeJS.ProcessEnv): Promise<string | null> {
  const stateDir = env.DEVMOTER_SECURITY_DIR || path.join(env.HOME || homedir(), ".devmoter", "security");
  const file = env[SECURITY_TOKEN_FILE_ENV] || path.join(stateDir, "api-token");
  try {
    const token = (await readFile(file, "utf8")).trim();
    return /^[0-9a-f]{32,128}$/.test(token) ? token : null;
  } catch {
    return null;
  }
}

export type AgentResult = { agent: "not-connected" } | { agent: "unreachable" } | { agent: "connected"; report: SecurityAgentReport };

/** Reads the posture from a loopback Security Agent. GET only, no credentials. */
export async function fetchAgentReport(env: NodeJS.ProcessEnv, fetcher: Fetcher = (url, init) => fetch(url, init), timeoutMs = 1500): Promise<AgentResult> {
  const configured = env[SECURITY_URL_ENV];
  if (!configured) return { agent: "not-connected" };
  const base = parseLoopbackUrl(configured);
  if (!base) return { agent: "unreachable" };
  const token = await readToken(env);
  if (!token) return { agent: "unreachable" };
  try {
    const response = await fetcher(new URL("/v1/posture", base), {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "manual",
      headers: { accept: "application/json", authorization: `Bearer ${token}` }
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { agent: "unreachable" };
    }
    const body = await readCapped(response);
    if (body === null) return { agent: "unreachable" };
    const report = parseAgentPosture(JSON.parse(body) as unknown);
    return report ? { agent: "connected", report } : { agent: "unreachable" };
  } catch {
    return { agent: "unreachable" };
  }
}
