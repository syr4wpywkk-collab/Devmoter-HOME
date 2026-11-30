import {
  FINDING_SEVERITIES,
  MECHANISM_IDS,
  SCAN_COVERAGES,
  type FindingSeverity,
  type MechanismStatus,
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

function parseFinding(v: unknown): SecurityFinding | null {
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

  const mechanisms: SecurityAgentReport["mechanisms"] = [];
  for (const m of value.mechanisms) {
    const id = isObject(m) ? oneOf(MECHANISM_IDS, m.id) : null;
    const status = isObject(m) ? oneOf<MechanismStatus>(["available", "core_only", "planned"], m.status) : null;
    if (!id || !status) return null;
    mechanisms.push({ id, status });
  }

  const scans: SecurityScanSummary[] = [];
  const findings: SecurityFinding[] = [];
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
      findings.push(...(parsed as SecurityFinding[]));
      scans.push({ source, target, coverage, findingCount: parsed.length, truncated: s.truncated === true });
    }
  }
  const rank = (s: FindingSeverity) => FINDING_SEVERITIES.indexOf(s);
  findings.sort((a, b) => rank(b.severity) - rank(a.severity));
  return {
    version,
    scannedAt,
    scans,
    findings: findings.slice(0, MAX_FINDINGS),
    findingTotal: findings.length,
    audit: { state: auditState, events },
    recovery: { keysActive, backupEngine: recovery.backup_engine },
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

export async function readCapped(response: Response): Promise<string | null> {
  if (Number(response.headers.get("content-length") ?? 0) > MAX_POSTURE_BYTES || !response.body) {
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
    if (size > MAX_POSTURE_BYTES) {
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
