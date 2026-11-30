import type { CapabilityDiscoveryReport, CapabilityEndpoint, ModuleAuthRequirement, ModuleHealthReport, ModuleOperationalSummary, ModuleReadinessReport, RuntimeCapability } from "../../../../packages/contracts/src/integration/index.ts";
import { looksLikeSecretValue } from "../../../../packages/wrapper-contracts/src/index.ts";
import type { HostCapabilities } from "../build/host.ts";
import type { SecurityPing } from "../security/agent.ts";
import type { AppView, ArtifactRecord } from "../service.ts";

export const WRAPPER_MODULE_VERSION = "0.1.0" as const;

const MODULE = { id: "wrapper", version: WRAPPER_MODULE_VERSION };
const HOME_SERVICE_READ: ModuleAuthRequirement = {
  scheme: "service-token",
  authorization: {
    principal: { kind: "service", id: "home" },
    action: "read",
    resource: { kind: "module", id: "wrapper" }
  }
};

export interface IntegrationFacts {
  host: HostCapabilities;
  security: SecurityPing;
  dataDirWritable: boolean;
  uiAvailable: boolean;
  appsReadable: boolean;
  apps: AppView[];
}

function endpoint(path: string, auth: ModuleAuthRequirement): CapabilityEndpoint {
  return { path, methods: ["GET"], apiVersion: 1, auth };
}

function target(host: HostCapabilities, id: string) {
  return host.targets.find((t) => t.id === id);
}

export function healthReport(now = new Date().toISOString()): ModuleHealthReport {
  return {
    schemaVersion: 1,
    module: MODULE,
    status: "pass",
    checkedAt: now,
    details: { implementation: "modules/wrapper", boundary: "loopback" }
  };
}

export function readinessReport(facts: Omit<IntegrationFacts, "apps">, now = new Date().toISOString()): ModuleReadinessReport {
  const checks = [
    {
      id: "data-directory",
      status: facts.dataDirWritable ? "pass" : "fail",
      required: true,
      detail: facts.dataDirWritable ? "module data directory is readable and writable" : "module data directory is not writable"
    },
    {
      id: "application-store",
      status: facts.appsReadable ? "pass" : "fail",
      required: true,
      detail: facts.appsReadable ? "application records are readable" : "at least one application record is unreadable or corrupt"
    },
    {
      id: "sandbox-runtime",
      status: facts.host.sandbox.bubblewrap ? "pass" : "fail",
      required: false,
      detail: facts.host.sandbox.reason
    },
    {
      id: "ui-dist",
      status: facts.uiAvailable ? "pass" : "fail",
      required: false,
      detail: facts.uiAvailable ? "operator UI bundle is present" : "operator UI bundle is missing; API remains available"
    },
    {
      id: "security-agent",
      status: !facts.security.configured ? "skipped" : facts.security.available ? "pass" : "fail",
      required: false,
      dependency: "security-agent",
      detail: !facts.security.configured
        ? "not configured; legacy loopback-only behavior remains available"
        : facts.security.available
          ? `connected${facts.security.version ? ` (Security Agent ${facts.security.version})` : ""}`
          : facts.security.reason
    }
  ] as const;
  const ready = checks.filter((c) => c.required).every((c) => c.status === "pass");
  return { schemaVersion: 1, module: MODULE, status: ready ? "ready" : "not-ready", checkedAt: now, checks: [...checks] };
}

export function runtimeCapabilities(facts: IntegrationFacts): RuntimeCapability[] {
  const securityUsable = facts.security.configured && facts.security.available;
  const android = target(facts.host, "android");
  const capabilities: RuntimeCapability[] = [
    {
      id: "app-generation",
      status: facts.appsReadable ? "available" : "unavailable",
      version: WRAPPER_MODULE_VERSION,
      detail: facts.appsReadable
        ? "implemented for the interactive owner workflow; permissioned cross-module invocation is not integrated"
        : "application store is unreadable; generation is refused rather than risking inconsistent state"
    },
    {
      id: "local-runtime",
      status: facts.host.sandbox.bubblewrap ? "available" : "degraded",
      version: WRAPPER_MODULE_VERSION,
      detail: facts.host.sandbox.bubblewrap
        ? "loopback runtime available; backend apps execute only in bubblewrap"
        : "static apps can run, but backend apps are refused because bubblewrap is unavailable"
    },
    {
      id: "binary-builds",
      status: "planned",
      detail: "Tauri and Electron binaries are not built by Wrapper in this release"
    },
    {
      id: "home-application-state",
      status: securityUsable && facts.appsReadable ? "available" : "unavailable",
      version: WRAPPER_MODULE_VERSION,
      endpoints: securityUsable && facts.appsReadable ? [endpoint("/v1/apps", HOME_SERVICE_READ)] : undefined,
      detail: securityUsable && facts.appsReadable
        ? "read-only generated application state for HOME service principals"
        : facts.security.configured
          ? "Security Agent is unreachable, so service-token authentication is fail-closed"
          : "requires DEVMOTER_SECURITY_AGENT_URL and a caller token for service:home"
    },
    {
      id: "integration-summary",
      status: securityUsable ? "available" : "unavailable",
      version: WRAPPER_MODULE_VERSION,
      endpoints: securityUsable ? [endpoint("/v1/integration/summary", HOME_SERVICE_READ)] : undefined,
      detail: securityUsable ? "canonical operational summary for HOME" : "service-token authentication is unavailable or fail-closed"
    },
    {
      id: "security-countermeasure-gate",
      status: securityUsable && facts.security.tokenConfigured ? "available" : "unavailable",
      detail: securityUsable && facts.security.tokenConfigured
        ? "mutating and executing owner operations are checked as service:wrapper without caching positive decisions"
        : facts.security.configured
          ? "Security Agent or wrapper service credential is unavailable; configured operations fail closed"
          : "not configured; existing approval and manifest-hash controls remain enforced"
    },
    {
      id: "security-secret-broker",
      status: securityUsable && facts.security.tokenConfigured ? "available" : "unavailable",
      detail: securityUsable && facts.security.tokenConfigured
        ? "broker lease references can deliver values only to generated child-process environments"
        : "not configured; environment-variable secret references remain supported"
    },
    {
      id: "security-approval",
      status: "not-integrated",
      detail: "permissioned cross-module invocation envelopes and side-effect classes are deferred in the shared contract"
    },
    {
      id: "security-audit",
      status: "not-integrated",
      detail: "local operator activity is recorded; a shared cross-module audit envelope is deferred"
    },
    {
      id: "devagent-generation",
      status: "not-integrated",
      detail: "DevAgent generation requests require the deferred permissioned invocation contract"
    },
    {
      id: "base-artifact-metadata",
      status: "not-integrated",
      detail: "artifact metadata is exposed locally, but the BASE artifact linkage contract is deferred"
    },
    { id: "target.pwa", status: "available", detail: "static PWA shell is generated and served on loopback" },
    { id: "target.tauri.project", status: "available", detail: target(facts.host, "tauri")?.reason ?? "Tauri project export" },
    { id: "target.tauri.binary", status: "planned", detail: "native Tauri compilation is not performed by Wrapper" },
    { id: "target.electron.project", status: "available", detail: target(facts.host, "electron")?.reason ?? "Electron project export" },
    { id: "target.electron.binary", status: "planned", detail: "Electron binary packaging is not performed by Wrapper" },
    { id: "target.android.project", status: "available", detail: "Android Gradle project is generated in the approved source tree" },
    {
      id: "target.android.debug-apk",
      status: android?.buildable ? "available" : "unavailable",
      detail: android?.reason ?? "Android toolchain unavailable"
    },
    { id: "target.android.release", status: "planned", detail: "release signing and distribution are not implemented" },
    { id: "target.ios.project", status: "available", detail: target(facts.host, "ios")?.reason ?? "iOS Xcode project export" },
    { id: "target.ios.ipa", status: "planned", detail: "IPA assembly requires macOS/Xcode outside Wrapper; project export includes build configurations" }
  ];
  return capabilities;
}

export function capabilitiesReport(facts: IntegrationFacts, now = new Date().toISOString()): CapabilityDiscoveryReport {
  return { schemaVersion: 1, module: MODULE, generatedAt: now, capabilities: runtimeCapabilities(facts) };
}

function artifactState(artifact: ArtifactRecord) {
  return {
    name: artifact.name,
    kind: artifact.kind,
    build: artifact.build,
    at: artifact.at,
    bytes: artifact.bytes,
    digest: artifact.digest ?? null,
    mediaType: artifact.mediaType ?? null,
    platform: artifact.platform ?? null,
    metadataSchemaVersion: artifact.schemaVersion ?? null
  };
}

function safeWorkflowDetail(value: string): string {
  if (looksLikeSecretValue(value)) return "[redacted]";
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 160);
}

/** Read-only application state safe to expose to the authenticated HOME service. */
export function applicationState(app: AppView) {
  const approved = app.approvedHash !== null && app.approvedHash === app.manifestHash;
  return {
    id: app.id,
    name: app.name,
    status: app.status,
    createdAt: app.createdAt,
    updatedAt: app.updatedAt,
    generation: {
      mode: app.proposal.mode.mode,
      implemented: app.proposal.mode.implemented,
      platforms: app.proposal.selected,
      frontend: app.proposal.frontend,
      backend: app.proposal.backend.framework,
      database: app.proposal.database.engine
    },
    approval: {
      state: approved ? "approved-current" : app.approvedHash ? "needs-reapproval" : "awaiting-approval",
      approvedAt: app.approvedAt,
      manifestHash: app.manifestHash,
      approvedHash: app.approvedHash,
      pendingEscalations: app.pendingEscalations
    },
    build: {
      current: app.currentBuild,
      lastError: app.lastBuildError ? "build failed; inspect the local Wrapper operator UI for the detailed log" : null,
      count: app.builds.length,
      history: app.builds.map((b) => ({ id: b.id, at: b.at, ok: b.ok, manifestHash: b.manifestHash, files: b.files, bytes: b.bytes, current: b.id === app.currentBuild }))
    },
    rollback: {
      available: app.builds.filter((b) => b.ok && b.id !== app.currentBuild).map((b) => b.id),
      currentBuild: app.currentBuild,
      automaticFailureRecovery: true
    },
    runtime: app.running ? { running: true, port: app.running.port, kind: app.running.kind, startedAt: app.running.startedAt, url: app.running.url } : { running: false },
    workflow: app.workflow.map((step) => ({ ...step, detail: safeWorkflowDetail(step.detail) })),
    quarantine: app.quarantine,
    artifacts: (app.artifacts ?? []).map(artifactState),
    storage: { sourceBytes: app.sourceBytes, dataBytes: app.dataBytes }
  };
}

export function operationalSummary(facts: IntegrationFacts, now = new Date().toISOString()): ModuleOperationalSummary & { applications: unknown } {
  const capabilities = runtimeCapabilities(facts).map(({ id, status, detail }) => detail === undefined ? { id, status } : { id, status, detail });
  const running = facts.apps.filter((a) => a.status === "running").length;
  const failed = facts.apps.filter((a) => a.lastBuildError).length;
  const awaiting = facts.apps.filter((a) => a.status === "awaiting-approval" || a.status === "needs-reapproval").length;
  const degraded = !facts.host.sandbox.bubblewrap || (facts.security.configured && !facts.security.available) || !facts.uiAvailable;
  const notices = [];
  if (!facts.appsReadable) notices.push({ severity: "error" as const, code: "application_store_unreadable", message: "at least one application record is unreadable; generation and state export are degraded" });
  if (!facts.host.sandbox.bubblewrap) notices.push({ severity: "warning" as const, code: "sandbox_unavailable", message: "bubblewrap is unavailable; backend-generated apps are refused rather than run unsandboxed" });
  if (facts.security.configured && !facts.security.available) notices.push({ severity: "warning" as const, code: "security_agent_unavailable", message: "Security Agent is configured but unreachable; gated operations fail closed" });
  if (!facts.security.configured) notices.push({ severity: "info" as const, code: "security_agent_not_configured", message: "Security Agent integration is not configured; local approval controls remain active" });
  return {
    schemaVersion: 1,
    module: "wrapper",
    version: WRAPPER_MODULE_VERSION,
    state: degraded ? "degraded" : "online",
    generatedAt: now,
    capabilities,
    notices,
    details: {
      applications: facts.apps.length,
      running,
      awaitingApproval: awaiting,
      failedBuilds: failed,
      sandbox: facts.host.sandbox.bubblewrap ? "available" : "unavailable",
      hostOs: facts.host.os,
      hostArch: facts.host.arch
    },
    applications: {
      readable: facts.appsReadable,
      count: facts.apps.length,
      states: facts.apps.map(applicationState)
    }
  };
}
