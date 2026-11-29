// Shared contracts between the HOME server, the HOME UI and module adapters.
// Every type here must stay free of secrets: nothing that crosses this
// boundary may carry API keys, tokens, credentials or raw upstream logs.

export type Locale = "ja" | "en";
export type LocalizedText = Readonly<Record<Locale, string>>;

export const MODULE_STATES = ["running", "stopped", "unavailable", "error", "not-integrated"] as const;
export type ModuleState = (typeof MODULE_STATES)[number];

/** How a module exists inside HOME today. */
export type ModuleKind =
  /** A process HOME can probe over a loopback health endpoint. */
  | "service"
  /** A library with no process of its own (consumed by other modules). */
  | "library"
  /** Only upstream sources are present; no runnable DevMoter component. */
  | "sources-only";

export type NavSection =
  | "home"
  | "development"
  | "agent"
  | "database"
  | "office"
  | "mathematics"
  | "security"
  | "projects"
  | "activity"
  | "settings";

export type ModuleId = string;

/** Why a module has the state it has. Codes, never free text from upstream. */
export type ModuleStateReason =
  | "healthy"
  | "auth-required"
  | "endpoint-not-configured"
  | "endpoint-rejected"
  | "connection-refused"
  | "timeout"
  | "health-slow"
  | "bad-response"
  | "probe-failed"
  | "no-runtime"
  | "sources-only"
  | "not-in-checkout";

export interface ModuleStatusReport {
  id: ModuleId;
  state: ModuleState;
  reason: ModuleStateReason;
  /** Version read from the module's own manifest or health endpoint; null when unknown. */
  version: string | null;
  /** Loopback URL the user can open; only set while the module is running. */
  openUrl: string | null;
  checkedAt: string;
}

export type Metric =
  | { state: "ok"; percent: number; usedBytes?: number; totalBytes?: number }
  | { state: "unavailable"; reason: "unsupported" | "sampling" | "error" };

export interface SystemMetrics {
  cpu: Metric;
  memory: Metric;
  storage: Metric;
}

export interface HomeRuntime {
  version: string;
  startedAt: string;
  bind: { host: string; port: number | null; loopbackOnly: boolean };
  telemetry: "disabled";
}

export type SecurityCheckId =
  | "loopback-bind"
  | "telemetry-disabled"
  | "no-external-assets"
  | "no-shell-api"
  | "secrets-not-exposed";

export interface SecurityCheck {
  id: SecurityCheckId;
  /** "pass" only for facts HOME verifies about itself at runtime or by construction. */
  state: "pass" | "fail";
}

export interface SecurityPosture {
  /** Whether a Security Agent is connected. HOME never claims safety without one. */
  agent: "connected" | "not-connected";
  /** Overall verdict. Without a connected agent this is always "unknown". */
  assessment: "unknown" | "attention" | "ok";
  selfChecks: SecurityCheck[];
}

export type SystemEventCode =
  | "home.started"
  | "module.state-changed"
  | "security.agent-not-connected";

export interface SystemEvent {
  id: string;
  at: string;
  code: SystemEventCode;
  moduleId?: ModuleId;
  from?: ModuleState;
  to?: ModuleState;
}

export interface HomeOverview {
  home: HomeRuntime;
  system: SystemMetrics;
  modules: ModuleStatusReport[];
  security: SecurityPosture;
  events: SystemEvent[];
}

export const HOME_API_PREFIX = "/api/home/v1";
