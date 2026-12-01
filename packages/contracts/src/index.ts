// Shared contracts between the HOME server, the HOME UI and module adapters.
// Every type here must stay free of secrets: nothing that crosses this
// boundary may carry API keys, tokens, credentials or raw upstream logs.

export type Locale = "ja" | "en";
export type LocalizedText = Readonly<Record<Locale, string>>;

import type { ModuleState, ModuleStateReason } from "./integration/module-state.ts";

export { MODULE_STATES, MODULE_STATE_REASONS } from "./integration/module-state.ts";
export type { ModuleState, ModuleStateReason } from "./integration/module-state.ts";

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
  | "vault"
  | "projects"
  | "activity"
  | "settings";

export type ModuleId = string;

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

export const SCAN_COVERAGES = ["not_scanned", "scanning", "scanned", "failed", "stale"] as const;
export type ScanCoverage = (typeof SCAN_COVERAGES)[number];
export const FINDING_SEVERITIES = ["info", "low", "medium", "high", "critical"] as const;
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];
export const MECHANISM_IDS = ["permissions", "recovery", "secrets", "logins", "detection", "countermeasures"] as const;
export type MechanismId = (typeof MECHANISM_IDS)[number];
export type MechanismStatus = "available" | "core_only" | "planned";

/** One scanner run as reported by the Security Agent. */
export interface SecurityScanSummary {
  source: string;
  target: string;
  coverage: ScanCoverage;
  findingCount: number;
  truncated: boolean;
}

/** A finding without any secret value: rule, location and fingerprint only. */
export interface SecurityFinding {
  ruleId: string;
  source: string;
  severity: FindingSeverity;
  target: string;
  line: number | null;
  message: string;
  fingerprint: string;
}

/** One active offline recovery key's lifecycle; never the key itself. */
export interface RecoveryKeyLifecycle {
  id: string;
  createdAt: string;
  lastTestedAt: string | null;
  rotationDue: boolean;
  testDue: boolean;
}

/** What the offline recovery CLI last recorded for a backup or restore test. */
export interface RecoveryRun {
  at: string;
  ok: boolean;
}

export const BACKUP_SCHEDULES = ["hourly", "daily", "weekly"] as const;
export type BackupSchedule = (typeof BACKUP_SCHEDULES)[number];

/** What a backup protects and the measured size of that set; never file contents. */
export interface BackupProtection {
  repo: string | null;
  sources: string[];
  databases: number;
  files: number | null;
  bytes: number | null;
  /** False when some entries could not be measured or the measurement cap was hit. */
  complete: boolean;
  measuredAt: string | null;
}

export interface SecurityRecoveryStatus {
  keysActive: number;
  backupEngine: boolean;
  keys: RecoveryKeyLifecycle[];
  lastBackup: RecoveryRun | null;
  schedule: BackupSchedule | null;
  /** Scheduled, but no successful backup within two intervals. */
  backupOverdue: boolean;
  lastRestoreTest: RecoveryRun | null;
  /** Null when neither a backup nor a schedule has recorded its protection scope yet. */
  backupProtection: BackupProtection | null;
  /** Contained incidents still waiting for an approved resolution. */
  incidentsUnresolved: number;
}

export interface SecurityAgentReport {
  version: string;
  /** When the last scan finished; null when the agent has never scanned. */
  scannedAt: string | null;
  scans: SecurityScanSummary[];
  /** Highest severity first, capped. */
  findings: SecurityFinding[];
  findingTotal: number;
  /** Findings left out of `findings` because a disposition is in force (Detection Center). */
  suppressedTotal: number;
  audit: { state: "ok" | "missing" | "broken"; events: number };
  recovery: SecurityRecoveryStatus;
  mechanisms: { id: MechanismId; status: MechanismStatus }[];
}

export const DETECTION_DISPOSITIONS = ["false_positive", "accepted_risk"] as const;
export type DetectionDisposition = (typeof DETECTION_DISPOSITIONS)[number];
/** Longest a disposition may last, in days; every disposition expires. */
export const DETECTION_MAX_DAYS: Record<DetectionDisposition, number> = { false_positive: 365, accepted_risk: 90 };
export const DETECTION_MAX_REASON = 500;

export interface DetectionMark {
  state: DetectionDisposition;
  reason: string;
  by: string;
  at: string;
  expiresAt: string;
}

export interface DetectionFinding extends SecurityFinding {
  /** Identifies this finding of this scan target; used to record or reopen a disposition. */
  key: string;
  /** When this finding first appeared in a scan; empty when the Agent has no record. */
  firstSeen: string;
  disposition: DetectionMark | null;
}

export interface DetectionChange {
  at: string;
  actor: string;
  kind: "mark" | "reopen";
  fingerprint: string;
  ruleId: string;
  state: DetectionDisposition | null;
  reason: string;
  expiresAt: string;
}

export interface DetectionScanRecord {
  at: string;
  findings: number;
  critical: number;
  high: number;
  /** Scanners that did not reach full coverage. */
  notClean: number;
  newTotal: number;
  resolvedTotal: number;
}

/** Detection Center: the last scan's findings with their dispositions, and what changed. */
export interface HomeDetection {
  scannedAt: string | null;
  coverage: SecurityScanSummary[];
  /** Highest severity first. */
  findings: DetectionFinding[];
  /** Newest first. */
  history: DetectionChange[];
  /** Newest first. */
  scans: DetectionScanRecord[];
}

export interface SecurityPosture {
  /** Whether a Security Agent answered. HOME never claims safety without one. */
  agent: "connected" | "not-connected" | "unreachable";
  /**
   * Overall verdict. "unknown" unless the agent is connected and every
   * scanner fully covered its target; "ok" only with full coverage, no
   * findings and an intact audit chain.
   */
  assessment: "unknown" | "attention" | "ok";
  selfChecks: SecurityCheck[];
  /** Present only while the agent is connected. */
  report?: SecurityAgentReport;
}

export const SANDBOX_BACKENDS = ["bubblewrap", "gvisor", "rootless_docker"] as const;
export type SandboxBackend = (typeof SANDBOX_BACKENDS)[number];
/** What a backend can confine; anything not listed is not confined by it. */
export const SANDBOX_ENFORCEMENTS = ["network", "filesystem", "processes", "memory", "cpu", "files"] as const;
export type SandboxEnforcement = (typeof SANDBOX_ENFORCEMENTS)[number];
export const SANDBOX_OUTCOMES = ["ok", "failed", "timeout", "refused"] as const;
export type SandboxOutcome = (typeof SANDBOX_OUTCOMES)[number];
export const SANDBOX_STAGING = ["staged", "committed", "rolled_back", "none"] as const;
export type SandboxStaging = (typeof SANDBOX_STAGING)[number];
export const SANDBOX_NETWORK = ["none", "loopback", "allowlist"] as const;
export type SandboxNetwork = (typeof SANDBOX_NETWORK)[number];
/** Countermeasures that isolate or stop an agent. */
export const ISOLATING_MEASURES = ["isolate_process", "stop_agent", "halt_tool_execution", "restrict_network"] as const;
export type IsolatingMeasure = (typeof ISOLATING_MEASURES)[number];

export interface SandboxBackendStatus {
  backend: SandboxBackend;
  available: boolean;
  version: string | null;
  enforces: SandboxEnforcement[];
  note: string | null;
}

export interface SandboxCheck {
  name: string;
  passed: boolean;
  detail: string | null;
}

/** The last isolation self-test. */
export interface SandboxVerification {
  checkedAt: string;
  backend: SandboxBackend;
  passed: boolean;
  checks: SandboxCheck[];
  /** Architecture and OS the proof was produced on; null in older state files. */
  arch: string | null;
  os: string | null;
}

export interface SandboxRun {
  id: string;
  agent: string | null;
  /** Null when the run was refused before a backend was chosen. */
  backend: SandboxBackend | null;
  command: string[];
  startedAt: string;
  finishedAt: string | null;
  network: SandboxNetwork;
  outcome: SandboxOutcome;
  exitCode: number | null;
  staging: SandboxStaging;
  detail: string | null;
}

export interface IsolatedAgent {
  /** Countermeasure id, for `devmoter-security counter release --id CM --confirm CM`. */
  id: string;
  measure: IsolatingMeasure;
  /** `kind:id`; null when the measure applies to every agent. */
  target: string | null;
  reason: string;
  appliedAt: string;
}

export interface SandboxStatus {
  /** When backends were last probed; null when never. */
  checkedAt: string | null;
  backends: SandboxBackendStatus[];
  /** null: never verified, which is never read as safe. */
  verification: SandboxVerification | null;
  /** Newest first. */
  runs: SandboxRun[];
  isolated: IsolatedAgent[];
}

/** `unreadable`: the agent answered but could not read its sandbox or defense state (fail closed). */
export type HomeSandbox =
  | { agent: "not-connected" }
  | { agent: "unreachable" }
  | { agent: "unreadable" }
  | { agent: "connected"; sandbox: SandboxStatus };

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

/** "off" keeps HOME open to anyone on loopback (default); "required" needs a Security Agent login. */
export type HomeAuthMode = "off" | "required";

export interface HomeAuthSession {
  id: string;
  user: string;
  method: string;
  mfa: boolean;
  /** This browser's device id was used to sign in. */
  thisDevice: boolean;
  issuedAt: string;
  expiresAt: string;
  lastSeen: string;
  state: "active" | "expired" | "revoked";
  current: boolean;
  /** Opened right after several failed sign-ins. */
  suspicious: boolean;
}

export interface HomeAuthStatus {
  mode: HomeAuthMode;
  agent: "not-connected" | "unreachable" | "connected";
  /** At least one account exists on the Security Agent. */
  configured: boolean;
  session: HomeAuthSession | null;
  failedLogins24h: number | null;
  /** The agent's WebAuthn RP ID, or null when it has no passkey configuration. */
  passkeyRpId: string | null;
  /** Exact origins the agent accepts for WebAuthn ceremonies (empty when unavailable). */
  passkeyOrigins: string[];
}

/** A passkey of the signed-in user (no key material). */
/** `kind:id`, e.g. `agent:fast/coder-1`. */
export type HomePrincipal = string;

export interface HomePermissionGrant {
  id: string;
  subject: HomePrincipal;
  effect: "allow" | "deny";
  actions: string[];
  /** `kind:id`, with ` in module` / ` in project` scopes appended. */
  resource: string;
  grantedBy: HomePrincipal;
  /** The grant this one was delegated from. */
  parent: string;
  state: "active" | "expired" | "revoked";
  delegable: boolean;
  createdAt: string;
  expiresAt: string;
  revokedAt: string;
}

export interface HomePermissionFinding {
  kind: string;
  severity: string;
  grantId: string;
  subject: HomePrincipal;
}

export interface HomePermissionChange {
  at: string;
  actor: HomePrincipal;
  kind: string;
  grantId: string;
  /** Whose grant changed; empty when the Agent did not say. */
  subject: HomePrincipal;
}

export const VAULT_CATEGORIES = [
  "password", "ai_api_key", "oauth_token", "database_credential", "mcp_credential",
  "git_credential", "service_credential", "encryption_key", "recovery_material", "user_defined"
] as const;
export type VaultCategory = (typeof VAULT_CATEGORIES)[number];

export interface HomeVaultStatus {
  initialized: boolean;
  locked: boolean;
  /** This browser's session unlocked it; only that session may add, show or rotate. */
  unlockedByMe: boolean;
  locksAt: string;
  idleMs: number;
  keyGeneration: number | null;
  keyRotatedAt: string;
}

/** Vault entry metadata; never the value. */
export interface HomeVaultSecret {
  id: string;
  name: string;
  category: VaultCategory;
  createdAt: string;
  expiresAt: string;
  revokedAt: string;
  expired: boolean;
  expiringSoon: boolean;
  mine: boolean;
  reads: number;
  lastReadAt: string;
}

export interface HomeVaultLease {
  id: string;
  secretId: string;
  holder: HomePrincipal;
  purpose: string;
  destinations: string[];
  operations: string[];
  expiresAt: string;
  paths: string[];
  delivery: "proxy" | "value";
  inject: "bearer" | "x_api_key" | "x_goog_api_key";
  maxUses: number;
  uses: number;
  state: "active" | "expired" | "exhausted" | "revoked";
}

export interface HomeVault {
  status: HomeVaultStatus;
  secrets: HomeVaultSecret[];
  leases: HomeVaultLease[];
}

/** Strict AI-visible Vault catalog entry; never contains secret values, body, username, email, or freeform notes. */
export interface VaultCatalogEntry {
  opaqueRef: string;
  name: string;
  service: string;
  category: VaultCategory;
  exists: true;
}

/** Per-item AI catalog visibility grant; default-deny and separate external AI permission. */
export interface VaultCatalogGrant {
  secretId: string;
  opaqueRef: string;
  service: string;
  allowedForLocalAi: boolean;
  allowedForExternalAi: boolean;
  revokedAt?: string;
}

export interface VaultCatalogAuditEvent {
  at: string;
  action: "catalog_search" | "catalog_grant_revoked" | "catalog_denied";
  actor: "local_ai" | "external_ai";
  queryHash?: string;
  resultCount: number;
}

export interface VaultCatalogSearchResult {
  entries: VaultCatalogEntry[];
  truncated: boolean;
}

export interface HomePermissions {
  grants: HomePermissionGrant[];
  findings: HomePermissionFinding[];
  history: HomePermissionChange[];
}

export interface HomePasskey {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string;
  synced: boolean;
}

/** A browser that may skip the second factor (it still needs the password). */
export interface HomeTrustedDevice {
  id: string;
  thisBrowser: boolean;
  addedAt: string;
  expiresAt: string;
}

export interface HomeLoginActivity {
  at: string;
  method: string;
  success: boolean;
  event: string;
}

// Integration-wide module contracts (identity, health, readiness,
// capabilities, errors, events, API versions and dependency declarations).
export * from "./integration/index.ts";

export * from "./fast-chat.ts";
