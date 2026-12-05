import type {
  CapabilityDiscoveryReport,
  LocalizedText,
  ModuleHealthReport,
  ModuleOperationalSummary,
  ModuleReadinessReport,
  ModuleState,
  ModuleStatusReport,
  RuntimeCapabilityStatus
} from "@devmoter/contracts";
import {
  isObject,
  satisfiesVersionRequirement,
  validateCapabilityDiscoveryReport,
  validateModuleHealthReport,
  validateModuleOperationalSummary,
  validateModuleReadinessReport
} from "@devmoter/contracts";
import type { ModuleDefinition } from "@devmoter/module-registry";

/**
 * Browser-side reader for HOME API's additive per-module integration extension.
 * The browser never calls module servers directly: HOME API may add
 * `ModuleStatusReport.integration = { health?, readiness?, capabilities?, summary? }`,
 * where every present value is a canonical contract v1 payload. Missing values mean
 * "not reported"; malformed or module-mismatched values are ignored rather than
 * being shown as healthy, empty or zero.
 */
export type OperationalSummaryWithExtensions = ModuleOperationalSummary & Record<string, unknown>;

export type IntegrationEndpointKey = "health" | "readiness" | "capabilities" | "summary";
export type IntegrationEndpointProbeState = "available" | "not_declared" | "unavailable" | "unsupported" | "unauthorized" | "invalid" | "error";

export interface IntegrationEndpointStatus {
  state: IntegrationEndpointProbeState;
  auth: string | null;
  errorCode: string | null;
  status: number | null;
  retryable: boolean;
}

export interface ModuleIntegrationReports {
  /** HOME API provided an integration object, even if every individual report is absent. */
  provided: boolean;
  /** At least one canonical report passed validation and matched this module id. */
  reported: boolean;
  health: ModuleHealthReport | null;
  readiness: ModuleReadinessReport | null;
  capabilities: CapabilityDiscoveryReport | null;
  summary: OperationalSummaryWithExtensions | null;
  /** Bounded HOME acquisition metadata: declared/not-declared/failure, never upstream messages. */
  endpointStates: Record<IntegrationEndpointKey, IntegrationEndpointStatus> | null;
  /** Canonical fields present but rejected; never show raw validation errors or upstream payloads. */
  invalid: string[];
}

const NO_INTEGRATION: ModuleIntegrationReports = {
  provided: false,
  reported: false,
  health: null,
  readiness: null,
  capabilities: null,
  summary: null,
  endpointStates: null,
  invalid: []
};

const ENDPOINT_KEYS = ["health", "readiness", "capabilities", "summary"] as const;
const ENDPOINT_STATES = ["available", "not_declared", "unavailable", "unsupported", "unauthorized", "invalid", "error"] as const;
const ERROR_CODE = /^[a-z][a-z0-9_]{0,79}$/;

function endpointStatus(value: unknown): IntegrationEndpointStatus | null {
  if (!isObject(value) || !ENDPOINT_STATES.includes(value.state as IntegrationEndpointProbeState)) return null;
  return {
    state: value.state as IntegrationEndpointProbeState,
    auth: typeof value.auth === "string" && /^[a-z][a-z0-9-]{0,39}$/.test(value.auth) ? value.auth : null,
    errorCode: typeof value.errorCode === "string" && ERROR_CODE.test(value.errorCode) ? value.errorCode : null,
    status: typeof value.status === "number" && Number.isInteger(value.status) && value.status >= 400 && value.status <= 599 ? value.status : null,
    retryable: value.retryable === true
  };
}

function endpointStates(value: unknown): Record<IntegrationEndpointKey, IntegrationEndpointStatus> | null {
  if (!isObject(value)) return null;
  const entries = ENDPOINT_KEYS.map((key) => [key, endpointStatus(value[key])] as const);
  return entries.every(([, status]) => status !== null)
    ? Object.fromEntries(entries) as Record<IntegrationEndpointKey, IntegrationEndpointStatus>
    : null;
}

function identityMatches(value: { module: { id: string } }, moduleId: string): boolean {
  return value.module.id === moduleId;
}

export function readModuleIntegration(report: ModuleStatusReport | undefined): ModuleIntegrationReports {
  if (!report) return NO_INTEGRATION;
  const container = (report as unknown as { integration?: unknown }).integration;
  if (!isObject(container)) return NO_INTEGRATION;

  const invalid: string[] = [];
  let health: ModuleHealthReport | null = null;
  let readiness: ModuleReadinessReport | null = null;
  let capabilities: CapabilityDiscoveryReport | null = null;
  let summary: OperationalSummaryWithExtensions | null = null;

  if (container.health !== undefined && container.health !== null) {
    if (validateModuleHealthReport(container.health).length === 0 && identityMatches(container.health as ModuleHealthReport, report.id)) {
      health = container.health as ModuleHealthReport;
    } else invalid.push("health");
  }
  if (container.readiness !== undefined && container.readiness !== null) {
    if (validateModuleReadinessReport(container.readiness).length === 0 && identityMatches(container.readiness as ModuleReadinessReport, report.id)) {
      readiness = container.readiness as ModuleReadinessReport;
    } else invalid.push("readiness");
  }
  if (container.capabilities !== undefined && container.capabilities !== null) {
    if (validateCapabilityDiscoveryReport(container.capabilities).length === 0 && identityMatches(container.capabilities as CapabilityDiscoveryReport, report.id)) {
      capabilities = container.capabilities as CapabilityDiscoveryReport;
    } else invalid.push("capabilities");
  }
  if (container.summary !== undefined && container.summary !== null) {
    const candidate = container.summary as ModuleOperationalSummary;
    if (validateModuleOperationalSummary(container.summary).length === 0 && candidate.module === report.id) {
      summary = container.summary as OperationalSummaryWithExtensions;
    } else invalid.push("summary");
  }

  return {
    provided: true,
    reported: Boolean(health || readiness || capabilities || summary),
    health,
    readiness,
    capabilities,
    summary,
    endpointStates: endpointStates(container.endpointStates),
    invalid
  };
}

export interface IntegrationEndpointIssueGroup {
  endpoints: IntegrationEndpointKey[];
  endpoint: IntegrationEndpointStatus;
}

export function integrationEndpointIssueGroups(integration: ModuleIntegrationReports): IntegrationEndpointIssueGroup[] {
  if (!integration.endpointStates) return [];
  const groups = new Map<string, IntegrationEndpointIssueGroup>();
  const detailKey = (endpoint: IntegrationEndpointStatus): string => {
    if (endpoint.state === "not_declared") return "not_declared";
    if (endpoint.state === "unsupported") return "unsupported";
    if (endpoint.state === "invalid") return "invalid";
    if (endpoint.state === "unauthorized") {
      const kind = endpoint.errorCode === "forbidden" ? "forbidden" : "unauthorized";
      const status = endpoint.status ?? (endpoint.errorCode === "forbidden" ? 403 : 401);
      return `unauthorized:${kind}:${status}`;
    }
    if (endpoint.errorCode === "auth_unavailable") return "auth_unavailable";
    if (endpoint.errorCode === "dependency_unavailable") return "dependency_unavailable";
    return "fetch_failed";
  };
  for (const key of ENDPOINT_KEYS) {
    const endpoint = integration.endpointStates[key];
    if (endpoint.state === "available") continue;
    const groupKey = detailKey(endpoint);
    const existing = groups.get(groupKey);
    if (existing) existing.endpoints.push(key);
    else groups.set(groupKey, { endpoints: [key], endpoint });
  }
  return [...groups.values()];
}

export interface IntegrationCoverage {
  /** Service modules present in HOME's active status response; libraries are excluded by contract. */
  total: number;
  reported: number;
  invalid: number;
  unreported: number;
  /** Library modules present in the status response. They have no independent runtime endpoint. */
  libraries: number;
}

/**
 * Coverage is measured against service modules actually present in HOME's active
 * status response. Catalog entries HOME did not probe are not silently counted,
 * and libraries are reported separately because contract v1 forbids independent
 * library HTTP endpoints.
 */
export function integrationCoverage(definitions: readonly ModuleDefinition[], reports: readonly ModuleStatusReport[] | undefined): IntegrationCoverage {
  let reported = 0;
  let invalid = 0;
  let unreported = 0;
  let total = 0;
  let libraries = 0;
  for (const report of reports ?? []) {
    const definition = definitions.find((candidate) => candidate.id === report.id);
    if (!definition) continue;
    if (definition.kind === "library") {
      libraries += 1;
      continue;
    }
    if (definition.kind !== "service") continue;
    total += 1;
    const integration = readModuleIntegration(report);
    if (integration.reported) reported += 1;
    else unreported += 1;
    if (integration.invalid.length) invalid += 1;
  }
  return { total, reported, invalid, unreported, libraries };
}

export interface CapabilityRow {
  id: string;
  label: LocalizedText | null;
  declared: "available" | "planned" | "not-integrated" | null;
  runtime: RuntimeCapabilityStatus | null;
  runtimeSource: "discovery" | "summary" | null;
  detail: string | null;
}

/**
 * Runtime discovery is authoritative when present. Registry entries remain as
 * declarations, so a missing runtime row never becomes a callable feature.
 */
export function capabilityRows(definition: ModuleDefinition, integration: ModuleIntegrationReports): CapabilityRow[] {
  const rows: CapabilityRow[] = [];
  const seen = new Set<string>();
  const pushRuntime = (runtime: { id: string; status: RuntimeCapabilityStatus; detail?: string }, source: "discovery" | "summary") => {
    if (seen.has(runtime.id)) return;
    const declared = definition.capabilities.find((capability) => capability.id === runtime.id);
    rows.push({
      id: runtime.id,
      label: declared?.label ?? null,
      declared: declared?.status ?? null,
      runtime: runtime.status,
      runtimeSource: source,
      detail: runtime.detail ?? null
    });
    seen.add(runtime.id);
  };
  for (const runtime of integration.capabilities?.capabilities ?? []) pushRuntime(runtime, "discovery");
  if (!integration.capabilities) {
    for (const runtime of integration.summary?.capabilities ?? []) pushRuntime(runtime, "summary");
  }
  for (const declared of definition.capabilities) {
    if (seen.has(declared.id)) continue;
    rows.push({ id: declared.id, label: declared.label, declared: declared.status, runtime: null, runtimeSource: null, detail: null });
  }
  return rows;
}

export interface CapabilityListModel {
  runtimeReported: boolean;
  runtimeRows: CapabilityRow[];
  declaredRows: CapabilityRow[];
  declaredOnlyCount: number;
}

export function capabilityListModel(definition: ModuleDefinition, integration: ModuleIntegrationReports): CapabilityListModel {
  const rows = capabilityRows(definition, integration);
  const runtimeRows = rows.filter((row) => row.runtime !== null);
  return {
    runtimeReported: Boolean(integration.capabilities || integration.summary),
    runtimeRows,
    declaredRows: rows.filter((row) => row.declared !== null),
    declaredOnlyCount: rows.length - runtimeRows.length
  };
}

export type DependencyAvailability = "satisfied" | "missing" | "incompatible" | "unavailable" | "unknown";
export type DependencyTargetState = ModuleState | "unregistered" | "unreported";

export interface DependencyRow {
  moduleId: string;
  dependencyId: string;
  optional: boolean;
  versionRange: string;
  capabilities: string[];
  reason: string | null;
  targetState: DependencyTargetState;
  targetVersion: string | null;
  availability: DependencyAvailability;
}

export function dependencyRows(
  definition: ModuleDefinition,
  definitions: readonly ModuleDefinition[],
  reports: readonly ModuleStatusReport[] | undefined
): DependencyRow[] {
  return (definition.dependencies ?? []).map((dependency) => {
    const target = definitions.find((candidate) => candidate.id === dependency.module);
    const report = reports?.find((candidate) => candidate.id === dependency.module);
    let availability: DependencyAvailability;
    let targetState: DependencyTargetState;
    if (!target) {
      availability = "missing";
      targetState = "unregistered";
    } else if (!report) {
      availability = "unknown";
      targetState = "unreported";
    } else {
      targetState = report.state;
      if (!report.version) availability = "unknown";
      else if (!satisfiesVersionRequirement(report.version, dependency.version)) availability = "incompatible";
      else if (target.kind === "service" && report.state !== "running") availability = "unavailable";
      else if (target.kind === "service" && (dependency.capabilities ?? []).length > 0) {
        const rows = capabilityRows(target, readModuleIntegration(report));
        const required = (dependency.capabilities ?? []).map(id => rows.find(row => row.id === id)?.runtime ?? null);
        availability = required.some(status => status !== null && status !== "available") ? "unavailable"
          : required.some(status => status === null) ? "unknown" : "satisfied";
      } else availability = "satisfied";
    }
    return {
      moduleId: definition.id,
      dependencyId: dependency.module,
      optional: dependency.optional === true,
      versionRange: dependency.version,
      capabilities: [...(dependency.capabilities ?? [])],
      reason: dependency.reason ?? null,
      targetState,
      targetVersion: report?.version ?? null,
      availability
    };
  });
}

export function allDependencyRows(definitions: readonly ModuleDefinition[], reports: readonly ModuleStatusReport[] | undefined): DependencyRow[] {
  return definitions.flatMap((definition) => dependencyRows(definition, definitions, reports));
}


export type LibraryLoadState = "loaded" | "unverified";
export type LibraryConsumerVerification = "verified" | "unverified" | "not-applicable";

/** Source presence/version is evidence of checkout installation only, never of runtime use. */
export function libraryLoadState(report: ModuleStatusReport | undefined): LibraryLoadState {
  return report?.version ? "loaded" : "unverified";
}

/**
 * Contract v1 has no consuming-side library-attestation payload. A same-named
 * product capability is not proof that the consuming service embeds this shared
 * library, so HOME must remain unverified rather than inferring use.
 */
export function libraryConsumerVerification(
  definition: ModuleDefinition,
  _definitions: readonly ModuleDefinition[],
  _reports: readonly ModuleStatusReport[] | undefined
): LibraryConsumerVerification {
  if (definition.kind !== "library") return "not-applicable";
  return "unverified";
}

function numberValue(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.floor(value);
}

function booleanValue(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function textValue(value: unknown, max = 180): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return cleaned ? cleaned.slice(0, max) : null;
}

function timeValue(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  }
  if (typeof value === "string" && !Number.isNaN(Date.parse(value))) return new Date(value).toISOString();
  return null;
}

export interface FastBackendState {
  id: string;
  state: string | null;
  available: boolean | null;
  total: number | null;
  active: number | null;
}

export interface FastSessionItem {
  id: string;
  title: string | null;
  backend: string | null;
  active: boolean | null;
  updatedAt: string | null;
}

export interface FastProjectItem {
  id: string;
  name: string | null;
  addedAt: string | null;
}

export interface FastOperations {
  sessionsTotal: number | null;
  sessionsActive: number | null;
  backends: FastBackendState[];
  recentSessions: FastSessionItem[];
  sessionsReported: boolean;
  controlQueued: number | null;
  controlNeedsReview: number | null;
  runsTotal: number | null;
  runsActive: number | null;
  runsWaitingForApproval: number | null;
  projectsTotal: number | null;
  recentProjects: FastProjectItem[];
  projectsReported: boolean;
}

/** Reads FAST's module-owned operational extension without treating absent data as zero. */
export function fastOperations(summary: OperationalSummaryWithExtensions | null | undefined): FastOperations | null {
  if (!summary || summary.module !== "fast") return null;
  const ai = isObject(summary.aiSessions) ? summary.aiSessions : null;
  const control = ai && isObject(ai.control) ? ai.control : null;
  const runs = isObject(summary.agentRuns) ? summary.agentRuns : null;
  const projects = isObject(summary.projects) ? summary.projects : null;

  const backends: FastBackendState[] = [];
  if (ai && isObject(ai.byBackend)) {
    for (const [id, raw] of Object.entries(ai.byBackend).slice(0, 8)) {
      if (!isObject(raw)) continue;
      backends.push({
        id: textValue(id, 40) ?? "unknown",
        state: textValue(raw.state, 40),
        available: booleanValue(raw.available),
        total: numberValue(raw.total),
        active: numberValue(raw.active)
      });
    }
  }

  const recentSessions: FastSessionItem[] = [];
  if (ai && Array.isArray(ai.items)) {
    for (const raw of ai.items.slice(0, 5)) {
      if (!isObject(raw)) continue;
      const id = textValue(raw.id, 200);
      if (!id) continue;
      recentSessions.push({
        id,
        title: textValue(raw.title),
        backend: textValue(raw.backend, 40),
        active: booleanValue(raw.active),
        updatedAt: timeValue(raw.updatedAt)
      });
    }
  }

  const recentProjects: FastProjectItem[] = [];
  if (projects && Array.isArray(projects.items)) {
    for (const raw of projects.items.slice(0, 5)) {
      if (!isObject(raw)) continue;
      const id = textValue(raw.id, 200);
      if (!id) continue;
      recentProjects.push({ id, name: textValue(raw.name), addedAt: timeValue(raw.addedAt) });
    }
  }

  const result: FastOperations = {
    sessionsTotal: numberValue(ai?.total),
    sessionsActive: numberValue(ai?.active),
    backends,
    recentSessions,
    sessionsReported: Array.isArray(ai?.items),
    controlQueued: numberValue(control?.queued),
    controlNeedsReview: numberValue(control?.needsReview),
    runsTotal: numberValue(runs?.total),
    runsActive: numberValue(runs?.active),
    runsWaitingForApproval: numberValue(runs?.waitingForApproval),
    projectsTotal: numberValue(projects?.total),
    recentProjects,
    projectsReported: Array.isArray(projects?.items)
  };
  return Object.entries(result).some(([key, value]) => key.endsWith("Reported") ? value === true : Array.isArray(value) ? value.length > 0 : value !== null) ? result : null;
}

export interface DevAgentTaskState {
  active: number | null;
  waitingForApproval: number | null;
  /** True only when at least one run-count field was present and valid; zero is a valid reported count. */
  runsReported: boolean;
  engineKind: string | null;
  engineReachable: boolean | null;
  securityConfigured: boolean | null;
  securityAvailable: boolean | null;
}

/** Reads DevAgent's module-owned run summary; absent or malformed fields stay unknown. */
export function devAgentTaskState(summary: OperationalSummaryWithExtensions | null | undefined): DevAgentTaskState | null {
  if (!summary || summary.module !== "devagent") return null;
  const runs = isObject(summary.runs) ? summary.runs : null;
  const engine = isObject(summary.engine) ? summary.engine : null;
  const security = isObject(summary.security) ? summary.security : null;
  const active = numberValue(runs?.active);
  const waitingForApproval = numberValue(runs?.waitingForApproval);
  const result: DevAgentTaskState = {
    active,
    waitingForApproval,
    runsReported: active !== null || waitingForApproval !== null,
    engineKind: textValue(engine?.kind, 80),
    engineReachable: booleanValue(engine?.reachable),
    securityConfigured: booleanValue(security?.configured),
    securityAvailable: booleanValue(security?.available)
  };
  return Object.entries(result).some(([key, value]) => key === "runsReported" ? value === true : value !== null) ? result : null;
}

export interface WrapperAppItem {
  id: string;
  name: string | null;
  status: string | null;
  approvalState: string | null;
  running: boolean | null;
  updatedAt: string | null;
}

export interface WrapperAppsState {
  total: number | null;
  running: number | null;
  awaitingApproval: number | null;
  failedBuilds: number | null;
  sandbox: string | null;
  readable: boolean | null;
  apps: WrapperAppItem[];
}

/** Reads Wrapper's canonical details plus its bounded application-state extension. */
export function wrapperAppsState(summary: OperationalSummaryWithExtensions | null | undefined): WrapperAppsState | null {
  if (!summary || summary.module !== "wrapper") return null;
  const details = summary.details ?? {};
  const extension = isObject(summary.applications) ? summary.applications : null;
  const apps: WrapperAppItem[] = [];
  if (extension && Array.isArray(extension.states)) {
    for (const raw of extension.states.slice(0, 8)) {
      if (!isObject(raw)) continue;
      const id = textValue(raw.id, 200);
      if (!id) continue;
      const runtime = isObject(raw.runtime) ? raw.runtime : null;
      const approval = isObject(raw.approval) ? raw.approval : null;
      apps.push({
        id,
        name: textValue(raw.name),
        status: textValue(raw.status, 60),
        approvalState: textValue(approval?.state, 60),
        running: booleanValue(runtime?.running),
        updatedAt: timeValue(raw.updatedAt)
      });
    }
  }
  const result: WrapperAppsState = {
    total: numberValue(details.applications),
    running: numberValue(details.running),
    awaitingApproval: numberValue(details.awaitingApproval),
    failedBuilds: numberValue(details.failedBuilds),
    sandbox: textValue(details.sandbox, 60),
    readable: booleanValue(extension?.readable),
    apps
  };
  return Object.values(result).some((value) => Array.isArray(value) ? value.length > 0 : value !== null) ? result : null;
}

export interface SecurityOperations {
  auditEvents: number | null;
  activeCountermeasures: number | null;
  activeRecoveryMethods: number | null;
  unresolvedIncidents: number | null;
  sandboxVerification: string | null;
}

/** Reads Security Agent's canonical details; absent details remain unknown rather than zero. */
export function securityOperations(summary: OperationalSummaryWithExtensions | null | undefined): SecurityOperations | null {
  if (!summary || summary.module !== "security-agent") return null;
  const details = summary.details ?? {};
  const result: SecurityOperations = {
    auditEvents: numberValue(details.auditEvents),
    activeCountermeasures: numberValue(details.activeCountermeasures),
    activeRecoveryMethods: numberValue(details.activeRecoveryMethods),
    unresolvedIncidents: numberValue(details.unresolvedIncidents),
    sandboxVerification: textValue(details.sandboxVerification, 60)
  };
  return Object.values(result).some((value) => value !== null) ? result : null;
}
