import type {
  CapabilityDiscoveryReport,
  ContractIssue,
  DeclaredCapabilityStatus,
  ModuleAuthScheme,
  ModuleEvent,
  ModuleHealthReport,
  ModuleHealthStatus,
  ModuleOperationalSummary,
  ModuleReadinessReport,
  ModuleStatusReport,
  SafeDetails
} from "@devmoter/contracts";

export const HOME_INTEGRATION_SCHEMA_VERSION = 1 as const;

export interface IntegrationIssue {
  code: string;
  path: string;
  message: string;
}

export interface IntegrationProbeError {
  code: string;
  message: string;
  retryable: boolean;
  status?: number;
  details?: SafeDetails;
  issues?: IntegrationIssue[];
}

export type IntegrationEndpointProbeState =
  | "available"
  | "not_declared"
  | "unavailable"
  | "unsupported"
  | "unauthorized"
  | "invalid"
  | "error";

export type IntegrationApiSurfaceState = "current" | "deprecated" | "retired" | "unversioned";

/** One declared module endpoint after HOME's bounded, validating probe. */
export interface IntegrationEndpointReport<T> {
  state: IntegrationEndpointProbeState;
  declared: boolean;
  path: string | null;
  apiVersion: number | null;
  apiSurface: IntegrationApiSurfaceState | null;
  auth: ModuleAuthScheme | null;
  format?: "current" | "legacy";
  report?: T;
  error?: IntegrationProbeError;
}

export interface IntegrationHealthPayload {
  format: "current" | "legacy";
  status: ModuleHealthStatus;
  version: string | null;
  report?: ModuleHealthReport;
}

export interface IntegrationManifestReport {
  state: "valid" | "missing" | "invalid";
  version: string | null;
  consistent: boolean;
  issues: IntegrationIssue[];
  consistencyIssues: IntegrationIssue[];
}

export interface IntegrationCapabilityFact {
  id: string;
  status: string;
  version?: string;
}

export type IntegrationEventEndpointState = "declared" | "not_declared" | "unavailable" | "unsupported";

/** Discovery facts for the optional event endpoint. Events themselves are fetched by the events route. */
export interface IntegrationEventEndpointReport {
  state: IntegrationEventEndpointState;
  path: string | null;
  apiVersion: number | null;
  apiSurface: IntegrationApiSurfaceState | null;
  auth: ModuleAuthScheme | null;
  error?: IntegrationProbeError;
}

export interface IntegrationDependencyReport {
  module: string;
  range: string;
  optional: boolean;
  capabilities: string[];
  observedVersion: string | null;
  state: "satisfied" | "missing" | "incompatible";
  issueCode?: string;
}

/** Safe acquisition metadata for one integration endpoint. It deliberately carries codes/statuses, not upstream messages or payloads. */
export interface HomeModuleIntegrationEndpointStatus {
  state: IntegrationEndpointProbeState;
  auth: ModuleAuthScheme | null;
  errorCode?: string;
  status?: number;
  retryable?: boolean;
}

/** Canonical contract payloads plus bounded provenance HOME may add to a module status without changing the legacy status contract. */
export interface HomeModuleIntegrationReports {
  health?: ModuleHealthReport;
  readiness?: ModuleReadinessReport;
  capabilities?: CapabilityDiscoveryReport;
  summary?: ModuleOperationalSummary;
  endpointStates?: Record<"health" | "readiness" | "capabilities" | "summary", HomeModuleIntegrationEndpointStatus>;
}

export interface HomeModuleIntegrationSnapshot {
  id: string;
  /** Process state compatible with the existing HOME module-state vocabulary. */
  status: ModuleStatusReport;
  manifest: IntegrationManifestReport;
  capabilities: {
    registry: IntegrationCapabilityFact[];
    declared: IntegrationCapabilityFact[];
  };
  endpoints: {
    health: IntegrationEndpointReport<IntegrationHealthPayload>;
    readiness: IntegrationEndpointReport<ModuleReadinessReport>;
    capabilities: IntegrationEndpointReport<CapabilityDiscoveryReport>;
    summary: IntegrationEndpointReport<ModuleOperationalSummary>;
    events: IntegrationEventEndpointReport;
  };
  compatibility: {
    api: "compatible" | "deprecated" | "incompatible" | "unknown";
    dependencies: IntegrationDependencyReport[];
  };
}

export interface HomeModuleIntegrationListResponse {
  schemaVersion: typeof HOME_INTEGRATION_SCHEMA_VERSION;
  generatedAt: string;
  modules: HomeModuleIntegrationSnapshot[];
}

export interface HomeModuleIntegrationResponse {
  schemaVersion: typeof HOME_INTEGRATION_SCHEMA_VERSION;
  generatedAt: string;
  module: HomeModuleIntegrationSnapshot;
}

export interface IntegrationEventSourceReport {
  module: string;
  state: IntegrationEndpointProbeState;
  path: string | null;
  events: number;
  invalidEvents: number;
  truncated: boolean;
  error?: IntegrationProbeError;
}

export interface HomeIntegrationEventsResponse {
  schemaVersion: typeof HOME_INTEGRATION_SCHEMA_VERSION;
  generatedAt: string;
  /** HOME uses bounded pulls rather than pretending a lossy stream is authoritative replication. */
  mode: "bounded-pull";
  events: ModuleEvent[];
  sources: IntegrationEventSourceReport[];
}

export function integrationIssue(issue: ContractIssue): IntegrationIssue {
  return { code: issue.code, path: issue.path, message: issue.message };
}

export type { DeclaredCapabilityStatus, ModuleEvent };
