import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  isCapabilityDiscoveryReport,
  isModuleHealthReport,
  isModuleOperationalSummary,
  isModuleReadinessReport,
  normalizeModuleError,
  normalizeModuleHealthReport,
  validateModuleIntegrationManifest,
  hasSecretLikeKey,
  issue as contractIssue,
  type CapabilityDiscoveryReport,
  type ModuleEndpointRef,
  type ContractIssue,
  type ModuleIntegrationManifest,
  type ModuleOperationalSummary,
  type ModuleReadinessReport
} from "@devmoter/contracts";
import { validateDefinitionManifestConsistency, validateDependencyVersions, type ModuleDefinition, type ModuleRegistry } from "@devmoter/module-registry";
import { TtlCache } from "./cache.ts";
import {
  endpointStateForError,
  integrationBaseUrlEnv,
  integrationError,
  planModuleEndpoint,
  probeContractEndpoint,
  type PayloadValidator
} from "./integration-http.ts";
import type {
  HomeModuleIntegrationReports,
  HomeModuleIntegrationSnapshot,
  IntegrationDependencyReport,
  IntegrationEndpointReport,
  IntegrationEventEndpointReport,
  IntegrationHealthPayload,
  IntegrationProbeError,
  IntegrationIssue,
  IntegrationManifestReport
} from "./integration-types.ts";
import { readHomeServiceToken } from "./service-token.ts";
import { resolveModuleStatus, type Fetcher } from "./module-status.ts";

const MAX_MANIFEST_BYTES = 128 * 1024;
const MAX_HEALTH_BYTES = 64 * 1024;
const MAX_DISCOVERY_BYTES = 256 * 1024;
const MAX_SUMMARY_BYTES = 512 * 1024;

export interface LoadedModule {
  definition: ModuleDefinition;
  manifest: ModuleIntegrationManifest | null;
  manifestReport: IntegrationManifestReport;
}

export interface ModuleIntegrationGatewayOptions {
  root: string;
  registry: ModuleRegistry;
  env: NodeJS.ProcessEnv;
  fetch?: Fetcher;
  timeoutMs?: number;
  statusTtlMs?: number;
  now?: () => Date;
}

export interface ModuleIntegrationGateway {
  manifests(): Promise<LoadedModule[]>;
  snapshots(): Promise<HomeModuleIntegrationSnapshot[]>;
  snapshot(id: string): Promise<HomeModuleIntegrationSnapshot | null>;
}

function convertIssues(issues: readonly ContractIssue[]): IntegrationIssue[] {
  return issues.slice(0, 8).map((item) => ({ code: item.code, path: item.path, message: item.message }));
}

async function loadModule(root: string, definition: ModuleDefinition): Promise<LoadedModule> {
  const file = path.join(root, definition.directory, "devmoter.module.json");
  const missing: IntegrationManifestReport = { state: "missing", version: null, consistent: false, issues: [], consistencyIssues: [] };
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    return { definition, manifest: null, manifestReport: missing };
  }
  if (Buffer.byteLength(text) > MAX_MANIFEST_BYTES) {
    return {
      definition,
      manifest: null,
      manifestReport: { state: "invalid", version: null, consistent: false, issues: [{ code: "payload_too_large", path: "", message: "manifest exceeds 128 KiB" }], consistencyIssues: [] }
    };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return {
      definition,
      manifest: null,
      manifestReport: { state: "invalid", version: null, consistent: false, issues: [{ code: "invalid_json", path: "", message: "manifest is not valid JSON" }], consistencyIssues: [] }
    };
  }
  const validation = validateModuleIntegrationManifest(value);
  if (validation.length > 0) {
    return {
      definition,
      manifest: null,
      manifestReport: { state: "invalid", version: null, consistent: false, issues: convertIssues(validation), consistencyIssues: [] }
    };
  }
  const manifest = value as ModuleIntegrationManifest;
  const consistency = validateDefinitionManifestConsistency(definition, manifest);
  return {
    definition,
    manifest,
    manifestReport: {
      state: "valid",
      version: manifest.version,
      consistent: consistency.length === 0,
      issues: [],
      consistencyIssues: convertIssues(consistency)
    }
  };
}

function usableManifest(loaded: LoadedModule): ModuleIntegrationManifest | null {
  const { definition, manifest } = loaded;
  return manifest && manifest.id === definition.id && manifest.kind === definition.kind ? manifest : null;
}

function identityMatches(reportModule: unknown, id: string): boolean {
  if (typeof reportModule === "string") return reportModule === id;
  return !!reportModule && typeof reportModule === "object" && (reportModule as { id?: unknown }).id === id;
}

// `authorization` is legitimate metadata in endpoint auth references, but the
// remaining secret-looking keys must never pass through HOME because unknown
// forward-compatible fields are otherwise preserved in canonical reports.
const REPORT_SECRET_KEY_PATTERN = /pass(word)?|secret|token|api[_-]?key|cookie|private[_-]?key|recovery[_-]?key/i;

function boundedReport(value: unknown, depth = 0): boolean {
  if (value === null || typeof value !== "object") return true;
  if (depth >= 12) return false;
  return Object.values(value).every(child => boundedReport(child, depth + 1));
}

function secretFieldIssue(): ContractIssue {
  return contractIssue("", "secret_field", "response contains a secret-looking field name");
}

function contractValidator<T>(validate: (value: unknown) => boolean, moduleId: string, moduleValue: (value: T) => unknown): PayloadValidator<T> {
  return (value) => {
    if (!boundedReport(value)) return { ok: false, issues: [contractIssue("", "invalid_response", "response nesting exceeds limit")] };
    // Report secret-shaped fields before schema validation, which also rejects
    // them. The depth guard must remain first, and neither check is bypassed.
    if (hasSecretLikeKey(value, REPORT_SECRET_KEY_PATTERN)) return { ok: false, issues: [secretFieldIssue()] };
    if (!validate(value)) return { ok: false, issues: [contractIssue("", "invalid_response", "response does not match the canonical schema")] };
    if (!identityMatches(moduleValue(value as T), moduleId)) return { ok: false, issues: [contractIssue("module.id", "module_mismatch", "response module identity does not match the probed module")] };
    return { ok: true, value: value as T };
  };
}

const validateHealth = (moduleId: string): PayloadValidator<IntegrationHealthPayload> => (value) => {
  if (!boundedReport(value)) return { ok: false, issues: [contractIssue("", "invalid_response", "response nesting exceeds limit")] };
  if (hasSecretLikeKey(value, REPORT_SECRET_KEY_PATTERN)) return { ok: false, issues: [secretFieldIssue()] };
  const normalized = normalizeModuleHealthReport(value);
  if (!normalized) return { ok: false, issues: [contractIssue("", "invalid_response", "health response is neither canonical nor a supported legacy shape")] };
  if (normalized.format === "current" && isModuleHealthReport(value) && value.module.id !== moduleId) {
    return { ok: false, issues: [contractIssue("module.id", "module_mismatch", "health response module identity does not match the probed module")] };
  }
  return {
    ok: true,
    format: normalized.format,
    value: {
      format: normalized.format,
      status: normalized.status,
      version: normalized.version,
      ...(normalized.format === "current" && isModuleHealthReport(value) ? { report: value } : {})
    }
  };
};

function emptyEndpoint<T>(): IntegrationEndpointReport<T> {
  return { state: "not_declared", declared: false, path: null, apiVersion: null, apiSurface: null, auth: null };
}

function manifestBlockedEndpoint<T>(loaded: LoadedModule): IntegrationEndpointReport<T> {
  if (loaded.manifestReport.state !== "invalid") return emptyEndpoint<T>();
  const error = integrationError("invalid_manifest", "Module manifest failed contract validation", { issues: loaded.manifestReport.issues });
  return { state: "invalid", declared: false, path: null, apiVersion: null, apiSurface: null, auth: null, error };
}

function eventPlanReport(plan: ReturnType<typeof planModuleEndpoint>, loaded: LoadedModule): IntegrationEventEndpointReport {
  if (!plan.endpoint) {
    if (loaded.manifestReport.state === "invalid") {
      return { state: "unsupported", path: null, apiVersion: null, apiSurface: null, auth: null, error: integrationError("invalid_manifest", "Module manifest failed contract validation") };
    }
    return { state: "not_declared", path: null, apiVersion: null, apiSurface: null, auth: null };
  }
  if (!plan.ready) {
    const error = plan.error ?? integrationError("unavailable", "Event endpoint is unavailable", { retryable: true });
    const probeState = endpointStateForError(error);
    return {
      state: probeState === "unsupported" || probeState === "unauthorized" || probeState === "invalid" ? "unsupported" : "unavailable",
      path: plan.endpoint.path,
      apiVersion: plan.apiVersion,
      apiSurface: plan.apiSurface,
      auth: plan.endpoint.auth.scheme,
      error
    };
  }
  return { state: "declared", path: plan.endpoint.path, apiVersion: plan.apiVersion, apiSurface: plan.apiSurface, auth: plan.endpoint.auth.scheme };
}

function withDerivedHealth(definition: ModuleDefinition, manifest: ModuleIntegrationManifest | null): ModuleDefinition {
  if (definition.health || definition.kind !== "service" || !manifest?.endpoints?.health) return definition;
  return {
    ...definition,
    health: {
      urlEnv: integrationBaseUrlEnv(definition),
      path: manifest.endpoints.health.path,
    }
  };
}

interface ProbeContext {
  root: string;
  env: NodeJS.ProcessEnv;
  fetch?: Fetcher;
  timeoutMs: number;
  now: () => Date;
}

type ProbedSnapshot = HomeModuleIntegrationSnapshot & { runtimeVersion?: string };

async function probeOne(loaded: LoadedModule, serviceToken: string | null, context: ProbeContext): Promise<ProbedSnapshot> {
  const { definition } = loaded;
  const manifest = usableManifest(loaded);
  const effective = withDerivedHealth(definition, manifest);
  const fetcher = context.fetch ?? ((url, init) => fetch(url, init));
  let runtimeVersion: string | undefined;
  const statusPromise = resolveModuleStatus(effective, { root: context.root, env: context.env, fetch: context.fetch, now: context.now, timeoutMs: context.timeoutMs, onRuntimeVersion: version => { runtimeVersion = version; } });

  let health: IntegrationEndpointReport<IntegrationHealthPayload> = manifestBlockedEndpoint(loaded);
  let readiness: IntegrationEndpointReport<ModuleReadinessReport> = manifestBlockedEndpoint(loaded);
  let capabilities: IntegrationEndpointReport<CapabilityDiscoveryReport> = manifestBlockedEndpoint(loaded);
  let summary: IntegrationEndpointReport<ModuleOperationalSummary> = manifestBlockedEndpoint(loaded);
  let events: IntegrationEventEndpointReport = { state: "not_declared", path: null, apiVersion: null, apiSurface: null, auth: null };

  if (definition.kind === "service" && manifest) {
    const plans = {
      health: planModuleEndpoint(definition, manifest, "health", context.env, serviceToken),
      readiness: planModuleEndpoint(definition, manifest, "readiness", context.env, serviceToken),
      capabilities: planModuleEndpoint(definition, manifest, "capabilities", context.env, serviceToken),
      summary: planModuleEndpoint(definition, manifest, "summary", context.env, serviceToken),
      events: planModuleEndpoint(definition, manifest, "events", context.env, serviceToken)
    };
    const readinessValidator = contractValidator<ModuleReadinessReport>(isModuleReadinessReport, definition.id, (value) => value.module);
    const capabilitiesValidator = contractValidator<CapabilityDiscoveryReport>(isCapabilityDiscoveryReport, definition.id, (value) => value.module);
    const summaryValidator = contractValidator<ModuleOperationalSummary>(isModuleOperationalSummary, definition.id, (value) => value.module);
    [health, readiness, capabilities, summary] = await Promise.all([
      probeContractEndpoint(plans.health, fetcher, definition.health?.timeoutMs ?? context.timeoutMs, MAX_HEALTH_BYTES, validateHealth(definition.id), [503]),
      probeContractEndpoint(plans.readiness, fetcher, context.timeoutMs, MAX_DISCOVERY_BYTES, readinessValidator, [503]),
      probeContractEndpoint(plans.capabilities, fetcher, context.timeoutMs, MAX_DISCOVERY_BYTES, capabilitiesValidator),
      probeContractEndpoint(plans.summary, fetcher, definition.health?.timeoutMs ?? context.timeoutMs, MAX_SUMMARY_BYTES, summaryValidator)
    ]);
    events = eventPlanReport(plans.events, loaded);
  }

  const status = await statusPromise;
  return {
    id: definition.id,
    status,
    ...(runtimeVersion ? { runtimeVersion } : {}),
    manifest: loaded.manifestReport,
    capabilities: {
      registry: definition.capabilities.map((capability) => ({ id: capability.id, status: capability.status })),
      declared: (manifest?.capabilities ?? []).map((capability) => ({ id: capability.id, status: capability.status, ...(capability.version ? { version: capability.version } : {}) }))
    },
    endpoints: { health, readiness, capabilities, summary, events },
    compatibility: { api: "unknown", dependencies: [] }
  };
}

function observedVersion(snapshot: ProbedSnapshot): string | undefined {
  const healthVersion = snapshot.endpoints.health.report?.version;
  if (healthVersion) return healthVersion;
  const summaryVersion = snapshot.endpoints.summary.report?.version;
  if (summaryVersion) return summaryVersion;
  return snapshot.runtimeVersion;
}

function withCompatibility(snapshots: ProbedSnapshot[], definitions: readonly ModuleDefinition[]): HomeModuleIntegrationSnapshot[] {
  const versions: Record<string, string | undefined> = {};
  for (const snapshot of snapshots) {
    const definition = definitions.find((item) => item.id === snapshot.id);
    if (definition) versions[snapshot.id] = observedVersion(snapshot);
  }
  const issues = validateDependencyVersions(definitions, versions);
  return snapshots.map((snapshot) => {
    const definition = definitions.find((item) => item.id === snapshot.id);
    const dependencies: IntegrationDependencyReport[] = (definition?.dependencies ?? []).map((dependency) => {
      const issue = issues.find((item) => item.module === snapshot.id && item.dependency === dependency.module);
      return {
        module: dependency.module,
        range: dependency.version,
        optional: dependency.optional ?? false,
        capabilities: [...(dependency.capabilities ?? [])],
        observedVersion: versions[dependency.module] ?? null,
        state: issue ? (issue.code === "missing-version" ? "missing" : "incompatible") : "satisfied",
        ...(issue ? { issueCode: issue.code } : {})
      };
    });
    const requiredReports = [snapshot.endpoints.health, snapshot.endpoints.readiness, snapshot.endpoints.capabilities];
    const api = snapshot.manifest.state !== "valid"
      ? "unknown" as const
      : requiredReports.some((report) => report.error?.code === "version_not_supported" || report.apiSurface === "retired")
        ? "incompatible" as const
        : requiredReports.some((report) => report.apiSurface !== "current" && report.apiSurface !== "deprecated")
          ? "unknown" as const
          : requiredReports.some((report) => report.apiSurface === "deprecated")
            ? "deprecated" as const
            : "compatible" as const;
    const { runtimeVersion: _runtimeVersion, ...publicSnapshot } = snapshot;
    return { ...publicSnapshot, compatibility: { api, dependencies } };
  });
}

function failedEndpoint<T>(error: ReturnType<typeof integrationError>): IntegrationEndpointReport<T> {
  return { state: "error", declared: false, path: null, apiVersion: null, apiSurface: null, auth: null, error };
}

function fallbackSnapshot(loaded: LoadedModule, now: () => Date): HomeModuleIntegrationSnapshot {
  const error = integrationError("probe_failed", "Module integration probe failed unexpectedly", { retryable: true });
  return {
    id: loaded.definition.id,
    status: {
      id: loaded.definition.id,
      state: "error",
      reason: "probe-failed",
      version: loaded.manifestReport.version,
      openUrl: null,
      checkedAt: now().toISOString()
    },
    manifest: loaded.manifestReport,
    capabilities: {
      registry: loaded.definition.capabilities.map((capability) => ({ id: capability.id, status: capability.status })),
      declared: (loaded.manifest?.capabilities ?? []).map((capability) => ({ id: capability.id, status: capability.status, ...(capability.version ? { version: capability.version } : {}) }))
    },
    endpoints: {
      health: failedEndpoint(error),
      readiness: failedEndpoint(error),
      capabilities: failedEndpoint(error),
      summary: failedEndpoint(error),
      events: { state: "unavailable", path: null, apiVersion: null, apiSurface: null, auth: null, error }
    },
    compatibility: { api: "unknown", dependencies: [] }
  };
}

function endpointStatus<T>(endpoint: IntegrationEndpointReport<T>) {
  const errorCode = endpoint.error?.code;
  return {
    state: endpoint.state,
    auth: endpoint.auth,
    ...(typeof errorCode === "string" && /^[a-z][a-z0-9_]{0,79}$/.test(errorCode) ? { errorCode } : {}),
    ...(typeof endpoint.error?.status === "number" && Number.isInteger(endpoint.error.status) && endpoint.error.status >= 400 && endpoint.error.status <= 599 ? { status: endpoint.error.status } : {}),
    ...(endpoint.error?.retryable === true ? { retryable: true } : {})
  };
}

/**
 * Maps an upstream module error to HOME's fixed dependency error.
 * Upstream free text is never echoed: it may carry secret-shaped material
 * (tokens, passwords), so the message is fixed and only the module,
 * endpoint and retryability are preserved.
 */
export function upstreamModuleError(
  value: unknown,
  status: number,
  moduleId: string,
  endpoint: ModuleEndpointRef | null
): IntegrationProbeError {
  const normalized = normalizeModuleError(value);
  return integrationError("dependency_unavailable", `Module ${moduleId} is unavailable`, {
    status,
    retryable: normalized?.retryable ?? status >= 500,
    details: { module: moduleId, ...(endpoint?.path ? { endpoint: endpoint.path } : {}) }
  });
}

/** Canonical payloads safe to expose as the additive `ModuleStatusReport.integration` extension. */
export function integrationReportPayload(snapshot: HomeModuleIntegrationSnapshot): HomeModuleIntegrationReports {
  const reports: HomeModuleIntegrationReports = {
    endpointStates: {
      health: endpointStatus(snapshot.endpoints.health),
      readiness: endpointStatus(snapshot.endpoints.readiness),
      capabilities: endpointStatus(snapshot.endpoints.capabilities),
      summary: endpointStatus(snapshot.endpoints.summary)
    }
  };
  const health = snapshot.endpoints.health.report;
  if (snapshot.endpoints.health.state === "available" && health?.format === "current" && health.report) reports.health = health.report;
  if (snapshot.endpoints.readiness.state === "available" && snapshot.endpoints.readiness.report) reports.readiness = snapshot.endpoints.readiness.report;
  if (snapshot.endpoints.capabilities.state === "available" && snapshot.endpoints.capabilities.report) reports.capabilities = snapshot.endpoints.capabilities.report;
  if (snapshot.endpoints.summary.state === "available" && snapshot.endpoints.summary.report) reports.summary = snapshot.endpoints.summary.report;
  return reports;
}

/** Contract-driven module adapter: manifest discovery, bounded endpoint probes, validation and version compatibility. */
export function createModuleIntegrationGateway(options: ModuleIntegrationGatewayOptions): ModuleIntegrationGateway {
  const now = options.now ?? (() => new Date());
  const ttl = options.statusTtlMs ?? 5000;
  const context: ProbeContext = { root: options.root, env: options.env, fetch: options.fetch, timeoutMs: options.timeoutMs ?? 1500, now };
  const manifestCache = new TtlCache(ttl, async () => Promise.all(options.registry.list().map((definition) => loadModule(options.root, definition))), now);
  const snapshotCache = new TtlCache(ttl, async () => {
    const loaded = await manifestCache.get();
    const serviceToken = await readHomeServiceToken(options.env);
    const probes = await Promise.all(loaded.map((item) => probeOne(item, serviceToken, context).catch(() => fallbackSnapshot(item, now))));
    return withCompatibility(probes, options.registry.list());
  }, now);

  return {
    manifests: () => manifestCache.get(),
    snapshots: () => snapshotCache.get(),
    snapshot: async (id) => (await snapshotCache.get()).find((snapshot) => snapshot.id === id) ?? null
  };
}
