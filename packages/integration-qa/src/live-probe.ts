import { isIP } from "node:net";
import {
  hasSecretLikeKey,
  isCapabilityDiscoveryReport,
  isModuleHealthReport,
  isModuleOperationalSummary,
  isModuleReadinessReport,
  validateCapabilityDiscoveryReport,
  validateModuleHealthReport,
  validateModuleOperationalSummary,
  validateModuleReadinessReport,
  type ModuleIntegrationManifest
} from "@devmoter/contracts";

export type LiveEndpointState = "available" | "auth-required" | "unavailable" | "not-declared" | "not-ready" | "invalid" | "error";

export interface LiveEndpointProbe {
  state: LiveEndpointState;
  status: number | null;
  error: string | null;
  issues: string[];
}

export interface LiveModuleProbe {
  id: string;
  baseUrl: string;
  endpoints: Record<"health" | "readiness" | "capabilities" | "summary", LiveEndpointProbe>;
  ok: boolean;
}

export interface LiveProbeInput {
  id: string;
  baseUrl: string;
  serviceToken?: string | null;
  /** A validated manifest determines endpoint paths and whether summary is declared. */
  manifest?: ModuleIntegrationManifest;
  /** Explicit expectation for callers without a manifest; absent means required. */
  summaryExpected?: boolean;
}

export interface LiveProbeOptions {
  timeoutMs?: number;
  maxBytes?: number;
  fetcher?: typeof fetch;
}

export interface LiveProbeReport {
  schemaVersion: 1;
  generatedAt: string;
  modules: LiveModuleProbe[];
  failureIsolation: "demonstrated" | "not-demonstrated" | "not-applicable";
  counts: Record<LiveEndpointState, number>;
}

const PATHS = {
  health: "/v1/integration/health",
  readiness: "/v1/integration/readiness",
  capabilities: "/v1/integration/capabilities",
  summary: "/v1/integration/summary"
} as const;

function isLoopbackHost(host: string): boolean {
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (bare === "localhost") return true;
  if (isIP(bare) === 4) return bare.split(".")[0] === "127";
  if (isIP(bare) === 6) return bare === "::1";
  return false;
}

export function parseLoopbackBaseUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) return null;
    return isLoopbackHost(url.hostname) ? url : null;
  } catch {
    return null;
  }
}

const emptyProbe = (error: string | null = null): LiveEndpointProbe => ({ state: "error", status: null, error, issues: [] });

async function readCapped(response: Response, maxBytes: number): Promise<string | null> {
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > maxBytes || !response.body) {
    await response.body?.cancel().catch(() => undefined);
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
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function reportIdentity(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const module = (value as { module?: unknown }).module;
  if (typeof module === "string") return module;
  if (module && typeof module === "object" && typeof (module as { id?: unknown }).id === "string") return (module as { id: string }).id;
  return null;
}

function validatePayload(kind: keyof typeof PATHS, value: unknown, expectedModule: string): string[] {
  const validators = {
    health: validateModuleHealthReport,
    readiness: validateModuleReadinessReport,
    capabilities: validateCapabilityDiscoveryReport,
    summary: validateModuleOperationalSummary
  } as const;
  const guards = {
    health: isModuleHealthReport,
    readiness: isModuleReadinessReport,
    capabilities: isCapabilityDiscoveryReport,
    summary: isModuleOperationalSummary
  } as const;
  const issues = validators[kind](value).slice(0, 8).map((item) => `${item.path}: ${item.message}`);
  if (!guards[kind](value)) return issues.length ? issues : ["payload does not match the canonical schema"];
  if (reportIdentity(value) !== expectedModule) issues.push(`module identity does not match ${expectedModule}`);
  if (hasSecretLikeKey(value, /pass(word)?|secret|token|api[_-]?key|cookie|private[_-]?key|recovery[_-]?key/i)) {
    issues.push("payload contains a secret-looking field name");
  }
  return issues;
}

async function probeEndpoint(
  base: URL,
  id: string,
  kind: keyof typeof PATHS,
  token: string | null,
  endpointPath: string,
  options: Required<Pick<LiveProbeOptions, "timeoutMs" | "maxBytes">> & Pick<LiveProbeOptions, "fetcher">
): Promise<LiveEndpointProbe> {
  const url = new URL(endpointPath, base.origin);
  if (url.origin !== base.origin) return emptyProbe("endpoint must remain on the module origin");
  const headers: Record<string, string> = { accept: "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const fetcher = options.fetcher ?? fetch;
  let response: Response;
  try {
    response = await fetcher(url, { signal: AbortSignal.timeout(options.timeoutMs), redirect: "manual", headers });
  } catch (error) {
    const code = (error as { cause?: { code?: string }; code?: string })?.cause?.code ?? (error as { code?: string })?.code;
    return { state: "unavailable", status: null, error: code || (error as Error)?.name || "probe failed", issues: [] };
  }
  if (response.status === 401 || response.status === 403) {
    return { state: "auth-required", status: response.status, error: null, issues: [] };
  }
  if (!response.ok && !(kind === "readiness" && response.status === 503)) {
    const state = response.status === 404 ? "unavailable" : "error";
    return { state, status: response.status, error: `HTTP ${response.status}`, issues: [] };
  }
  let body: string | null;
  try {
    body = await readCapped(response, options.maxBytes);
  } catch {
    return { state: "error", status: response.status, error: "response body could not be read", issues: [] };
  }
  if (body === null) return { state: "error", status: response.status, error: "response exceeded the byte cap", issues: [] };
  try {
    const value = JSON.parse(body) as unknown;
    const issues = validatePayload(kind, value, id);
    if (issues.length > 0) return { state: "invalid", status: response.status, error: "contract validation failed", issues };
    const report = value as { status?: string };
    if ((kind === "readiness" && report.status === "not-ready") || (kind === "health" && report.status === "fail")) {
      return { state: "not-ready", status: response.status, error: "module reports it is not ready", issues: [] };
    }
    if (response.status === 503) return { state: "invalid", status: response.status, error: "503 response contradicts readiness status", issues: [] };
    return { state: "available", status: response.status, error: null, issues: [] };
  } catch {
    return { state: "invalid", status: response.status, error: "response was not valid JSON", issues: [] };
  }
}

export async function probeIntegrationModule(input: LiveProbeInput, options: LiveProbeOptions = {}): Promise<LiveModuleProbe> {
  const base = parseLoopbackBaseUrl(input.baseUrl);
  const endpoints = {
    health: emptyProbe("not checked"),
    readiness: emptyProbe("not checked"),
    capabilities: emptyProbe("not checked"),
    summary: emptyProbe("not checked")
  };
  if (!base) {
    return { id: input.id, baseUrl: input.baseUrl, endpoints, ok: false };
  }
  const settings = { timeoutMs: options.timeoutMs ?? 1500, maxBytes: options.maxBytes ?? 256 * 1024, fetcher: options.fetcher };
  const token = input.serviceToken ?? null;
  const declaration = input.manifest?.endpoints;
  const run = (kind: keyof typeof PATHS) => {
    const endpoint = declaration?.[kind];
    // A shared service credential is never sent to a known public or owner-session endpoint.
    const credential = endpoint ? endpoint.auth.scheme === "service-token" ? token : null
      : kind === "capabilities" || kind === "summary" ? token : null;
    return probeEndpoint(base, input.id, kind, credential, endpoint?.path ?? PATHS[kind], settings);
  };
  [endpoints.health, endpoints.readiness, endpoints.capabilities, endpoints.summary] = await Promise.all([
    run("health"), run("readiness"), run("capabilities"),
    (input.manifest ? !declaration?.summary : input.summaryExpected === false)
      ? Promise.resolve({ state: "not-declared" as const, status: null, error: null, issues: [] })
      : run("summary")
  ]);
  const ok = Object.values(endpoints).every((probe) => probe.state === "available" || probe.state === "auth-required" || probe.state === "unavailable" || probe.state === "not-declared");
  return { id: input.id, baseUrl: input.baseUrl, endpoints, ok };
}

export async function probeIntegrationModules(inputs: readonly LiveProbeInput[], options: LiveProbeOptions = {}): Promise<LiveProbeReport> {
  const modules = await Promise.all(inputs.map((input) => probeIntegrationModule(input, options)));
  const counts: Record<LiveEndpointState, number> = { available: 0, "auth-required": 0, unavailable: 0, "not-declared": 0, "not-ready": 0, invalid: 0, error: 0 };
  for (const module of modules) {
    for (const endpoint of Object.values(module.endpoints)) counts[endpoint.state] += 1;
  }
  const required = (module: LiveModuleProbe) => [module.endpoints.health, module.endpoints.readiness, module.endpoints.capabilities];
  const availableModules = modules.filter(module => required(module).every(endpoint => endpoint.state === "available" || endpoint.state === "auth-required") && module.endpoints.health.state === "available");
  const unavailableModules = modules.filter(module => required(module).every(endpoint => endpoint.state === "unavailable"));
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    modules,
    failureIsolation: modules.length < 2 ? "not-applicable" : availableModules.some(working => unavailableModules.some(stopped => stopped.id !== working.id)) ? "demonstrated" : "not-demonstrated",
    counts
  };
}

export function liveReportHasBlockingFailures(report: LiveProbeReport, requireLive: boolean, serviceTokenSupplied: boolean): boolean {
  if (report.counts.invalid > 0 || report.counts.error > 0) return true;
  if (requireLive && (report.counts.unavailable > 0 || report.counts["not-ready"] > 0)) return true;
  if (serviceTokenSupplied && report.counts["auth-required"] > 0) return true;
  return false;
}

export function formatLiveMarkdown(report: LiveProbeReport): string {
  const lines = [
    "# Integration QA live probe",
    "",
    `- Generated: ${report.generatedAt}`,
    `- Failure isolation: ${report.failureIsolation}`,
    `- Endpoint states: ${report.counts.available} available, ${report.counts["auth-required"]} auth-required, ${report.counts.unavailable} unavailable, ${report.counts["not-declared"]} optional endpoints absent, ${report.counts["not-ready"]} not ready, ${report.counts.invalid} invalid, ${report.counts.error} error`,
    ""
  ];
  for (const module of report.modules) {
    lines.push(`## ${module.id}`, "");
    for (const [name, endpoint] of Object.entries(module.endpoints)) {
      lines.push(`- ${name}: **${endpoint.state}**${endpoint.status === null ? "" : ` HTTP ${endpoint.status}`}${endpoint.error ? ` — ${endpoint.error}` : ""}`);
      for (const issue of endpoint.issues) lines.push(`  - ${issue}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}
