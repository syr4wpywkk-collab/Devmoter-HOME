import type { ModuleStatusReport } from "@devmoter/contracts";
import type { ModuleDefinition } from "@devmoter/module-registry";
import { StatusBadge } from "@devmoter/ui";
import { useI18n } from "../../i18n/I18nProvider.tsx";
import type { MessageKey } from "../../i18n/messages.ts";
import type { Connection } from "../../hooks/useOverview.ts";
import { capabilityRows, dependencyRows, libraryConsumerVerification, libraryLoadState, readModuleIntegration, type DependencyRow, type IntegrationEndpointKey, type ModuleIntegrationReports } from "./model.ts";
import { declaredCapabilityTone, dependencyTone, healthTone, operationalStateTone, readinessTone, runtimeCapabilityTone } from "./presentation.ts";
import { ModuleOperationsView } from "./operations.tsx";

type Translate = (key: MessageKey, vars?: Record<string, string | number>) => string;

function dependencyTargetState(row: DependencyRow, t: Translate): string {
  if (row.targetState === "unregistered") return t("integration.target.unregistered");
  if (row.targetState === "unreported") return t("integration.target.unreported");
  return t(`state.${row.targetState}` as MessageKey);
}

function endpointDetail(integration: ModuleIntegrationReports, key: IntegrationEndpointKey, t: Translate): string | null {
  const endpoint = integration.endpointStates?.[key];
  if (!endpoint) return null;
  if (endpoint.state === "not_declared") return t("integration.endpoint.notDeclared");
  if (endpoint.state === "unsupported") return t("integration.endpoint.unsupported");
  if (endpoint.state === "invalid") return t("integration.endpoint.invalid");
  if (endpoint.state === "unauthorized") {
    return t(endpoint.errorCode === "forbidden" ? "integration.endpoint.forbidden" : "integration.endpoint.unauthorized", { status: endpoint.status ?? (endpoint.errorCode === "forbidden" ? 403 : 401) });
  }
  if (endpoint.state === "unavailable" || endpoint.state === "error") {
    if (endpoint.errorCode === "auth_unavailable") return t("integration.endpoint.authUnavailable");
    if (endpoint.errorCode === "dependency_unavailable") return t("integration.endpoint.dependencyUnavailable");
    return t("integration.endpoint.fetchFailed");
  }
  return null;
}

function endpointBadgeKey(integration: ModuleIntegrationReports, key: IntegrationEndpointKey, fallback: MessageKey): MessageKey {
  if (key === "summary" && integration.summary) return `integration.state.${integration.summary.state}` as MessageKey;
  const endpoint = integration.endpointStates?.[key];
  if (!endpoint || endpoint.state === "available") return fallback;
  if (endpoint.state === "not_declared") return "integration.endpointBadge.notDeclared";
  if (endpoint.state === "unauthorized") return "integration.endpointBadge.authFailed";
  if (endpoint.state === "unavailable" || endpoint.state === "error") return "integration.endpointBadge.fetchFailed";
  if (endpoint.state === "invalid") return "integration.endpointBadge.invalid";
  return "integration.endpointBadge.unsupported";
}

function IntegrationStatus({ module, report, modules, reports, connection }: { module: ModuleDefinition; report: ModuleStatusReport | undefined; modules: readonly ModuleDefinition[]; reports: readonly ModuleStatusReport[] | undefined; connection: Connection }) {
  const { t, formatTime } = useI18n();
  const integration = readModuleIntegration(report);
  const summaryState = integration.summary?.state ?? null;
  const badge = !report
    ? { tone: "muted" as const, label: connection === "connecting" ? t("integration.loading") : t("integration.notReportedShort") }
    : integration.invalid.length
      ? { tone: "warning" as const, label: t("integration.invalidShort") }
      : integration.reported
        ? { tone: "success" as const, label: t("integration.reportedShort") }
        : { tone: "muted" as const, label: t("integration.notReportedShort") };

  return (
    <div className="dm-card">
      <div className="dm-card-title-row">
        <h2>{t("integration.statusTitle")}</h2>
        <StatusBadge tone={badge.tone} label={badge.label} />
      </div>
      {!report ? (
        <p className="dm-muted">{connection === "connecting" ? t("integration.loadingDetail") : t("integration.noModuleReport")}</p>
      ) : !integration.provided ? (
        <p className="dm-muted">{t("integration.notProvided")}</p>
      ) : !integration.reported ? (
        <p className="dm-muted">{t("integration.noValidReports")}</p>
      ) : null}
      {integration.invalid.length ? <p className="dm-inline-warning">{t("integration.invalid", { fields: integration.invalid.join(", ") })}</p> : null}
      {module.kind === "library" ? <p className="dm-muted">{t("integration.libraryNote")}</p> : null}
      {module.kind === "sources-only" ? <p className="dm-muted">{t("integration.sourcesNote")}</p> : null}
      <dl className="dm-facts">
        <dt>{t("integration.health")}</dt>
        <dd>
          <StatusBadge tone={healthTone(integration.health?.status)} label={t(endpointBadgeKey(integration, "health", `integration.health.${integration.health?.status ?? "unknown"}` as MessageKey))} />
          {integration.health ? <span className="dm-muted"> {formatTime(integration.health.checkedAt)}</span> : null}
          {!integration.health && endpointDetail(integration, "health", t) ? <span className="dm-muted"> {endpointDetail(integration, "health", t)}</span> : null}
        </dd>
        <dt>{t("integration.readiness")}</dt>
        <dd>
          <StatusBadge tone={readinessTone(integration.readiness?.status)} label={t(endpointBadgeKey(integration, "readiness", `integration.readiness.${integration.readiness?.status ?? "unknown"}` as MessageKey))} />
          {integration.readiness ? <span className="dm-muted"> {formatTime(integration.readiness.checkedAt)}</span> : null}
          {!integration.readiness && endpointDetail(integration, "readiness", t) ? <span className="dm-muted"> {endpointDetail(integration, "readiness", t)}</span> : null}
        </dd>
        <dt>{t("integration.summary")}</dt>
        <dd>
          <StatusBadge tone={operationalStateTone(summaryState)} label={t(endpointBadgeKey(integration, "summary", `integration.state.${summaryState ?? "unreported"}` as MessageKey))} />
          {integration.summary ? <span className="dm-muted"> {formatTime(integration.summary.generatedAt)}</span> : null}
          {!integration.summary && endpointDetail(integration, "summary", t) ? <span className="dm-muted"> {endpointDetail(integration, "summary", t)}</span> : null}
        </dd>
        {module.kind === "library" ? (
          <>
            <dt>{t("integration.libraryLoad")}</dt>
            <dd>{t(`integration.libraryLoad.${libraryLoadState(report)}` as MessageKey)}</dd>
            <dt>{t("integration.consumerVerification")}</dt>
            <dd>{t(`integration.consumerVerification.${libraryConsumerVerification(module, modules, reports)}` as MessageKey)}</dd>
          </>
        ) : null}
      </dl>
      {integration.health?.error ? (
        <p className="dm-inline-warning"><code>{integration.health.error.code}</code> {integration.health.error.message}</p>
      ) : null}
    </div>
  );
}

function ReadinessChecks({ report }: { report: ModuleStatusReport | undefined }) {
  const { t } = useI18n();
  const readiness = readModuleIntegration(report).readiness;
  if (!readiness) return null;
  return (
    <div className="dm-card">
      <h2>{t("integration.readinessChecks")}</h2>
      {readiness.checks.length ? (
        <ul className="dm-check-list">
          {readiness.checks.map((check) => (
            <li key={check.id}>
              <StatusBadge tone={check.status === "pass" ? "success" : check.status === "fail" ? "danger" : "muted"} label={t(`integration.check.${check.status}` as MessageKey)} />
              <span><code>{check.id}</code>{check.dependency ? <span className="dm-muted"> → {check.dependency}</span> : null}</span>
              <span className="dm-pill">{check.required ? t("integration.dependencyRequired") : t("integration.dependencyOptional")}</span>
              {check.detail ? <span className="dm-muted">{check.detail}</span> : null}
            </li>
          ))}
        </ul>
      ) : <p className="dm-muted">{t("integration.noChecks")}</p>}
    </div>
  );
}

function Capabilities({ module, report }: { module: ModuleDefinition; report: ModuleStatusReport | undefined }) {
  const { t, text } = useI18n();
  const integration = readModuleIntegration(report);
  const rows = capabilityRows(module, integration);
  return (
    <div className="dm-card">
      <div className="dm-card-title-row">
        <h2>{t("integration.capabilities")}</h2>
        {module.kind === "library" ? <span className="dm-pill">{t("integration.libraryRuntime")}</span> : null}
      </div>
      <p className="dm-muted">{t(module.kind === "library" ? "integration.libraryCapabilitiesNote" : "integration.capabilitiesNote")}</p>
      {module.kind !== "library" && !integration.capabilities && endpointDetail(integration, "capabilities", t) ? <p className="dm-muted">{endpointDetail(integration, "capabilities", t)}</p> : null}
      <ul className="dm-capability-list">
        {rows.map((row) => (
          <li key={row.id}>
            <div className="dm-capability-list__main">
              <span>{row.label ? text(row.label) : <code>{row.id}</code>}</span>
              {row.label ? <code>{row.id}</code> : null}
              {row.detail ? <small>{row.detail}</small> : null}
            </div>
            <div className="dm-capability-list__badges">
              <span className="dm-capability-badge">
                <em>{t("integration.declared")}</em>
                <StatusBadge tone={declaredCapabilityTone(row.declared)} label={t(`integration.declaredStatus.${row.declared ?? "unregistered"}` as MessageKey)} />
              </span>
              <span className="dm-capability-badge">
                <em>{t("integration.runtime")}</em>
                <StatusBadge tone={runtimeCapabilityTone(row.runtime)} label={t(`integration.capability.${row.runtime ?? "unreported"}` as MessageKey)} />
              </span>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Dependencies({ module, modules, reports }: { module: ModuleDefinition; modules: readonly ModuleDefinition[]; reports: readonly ModuleStatusReport[] | undefined }) {
  const { t } = useI18n();
  const rows = dependencyRows(module, modules, reports);
  const name = (id: string) => modules.find((candidate) => candidate.id === id)?.name ?? id;
  return (
    <div className="dm-card">
      <h2>{t("integration.dependencies")}</h2>
      {rows.length ? (
        <ul className="dm-dependency-list dm-dependency-list--detail">
          {rows.map((row) => (
            <li key={row.dependencyId}>
              <span className="dm-dependency-list__path">
                <strong>{name(row.dependencyId)}</strong>
                <code>{row.versionRange}</code>
                {row.targetVersion ? <code>{row.targetVersion}</code> : null}
              </span>
              <span className="dm-dependency-list__meta">
                <span className="dm-muted">{dependencyTargetState(row, t)}</span>
                <span className="dm-pill">{row.optional ? t("integration.dependencyOptional") : t("integration.dependencyRequired")}</span>
                {row.capabilities.map((capability) => <code key={capability}>{capability}</code>)}
              </span>
              <StatusBadge tone={dependencyTone(row)} label={t(`integration.dependency.${row.availability}` as MessageKey)} />
            </li>
          ))}
        </ul>
      ) : <p className="dm-muted">{t("integration.noDependencies")}</p>}
    </div>
  );
}

function OperationalSummary({ module, report }: { module: ModuleDefinition; report: ModuleStatusReport | undefined }) {
  const { t, formatTime } = useI18n();
  const integration = readModuleIntegration(report);
  const summary = integration.summary;
  if (!summary) {
    return (
      <div className="dm-card">
        <h2>{t("integration.operations")}</h2>
        <p className="dm-muted">{module.kind === "library" ? t("integration.libraryNoSummary") : endpointDetail(integration, "summary", t) ?? t("integration.summaryMissing")}</p>
      </div>
    );
  }
  return (
    <div className="dm-card">
      <div className="dm-card-title-row">
        <h2>{t("integration.operations")}</h2>
        <StatusBadge tone={operationalStateTone(summary.state)} label={t(`integration.state.${summary.state}` as MessageKey)} />
      </div>
      <p className="dm-muted">{t("integration.generatedAt", { time: formatTime(summary.generatedAt) })}</p>
      {summary.notices?.length ? (
        <ul className="dm-integration-notices">
          {summary.notices.map((notice, index) => (
            <li key={`${notice.code}-${notice.at ?? index}`} className={`dm-notice dm-notice--${notice.severity === "error" ? "danger" : notice.severity === "warning" ? "warning" : "info"}`}>
              <code>{notice.code}</code>
              <span>{notice.message}</span>
            </li>
          ))}
        </ul>
      ) : null}
      <ModuleOperationsView moduleId={module.id} summary={summary} />
    </div>
  );
}

export function ModuleIntegrationPanel({ module, report, modules, reports, connection, includeOperations = true }: {
  module: ModuleDefinition;
  report: ModuleStatusReport | undefined;
  modules: readonly ModuleDefinition[];
  reports: readonly ModuleStatusReport[] | undefined;
  connection: Connection;
  includeOperations?: boolean;
}) {
  return (
    <>
      <IntegrationStatus module={module} report={report} modules={modules} reports={reports} connection={connection} />
      {includeOperations ? <OperationalSummary module={module} report={report} /> : null}
      <Capabilities module={module} report={report} />
      <ReadinessChecks report={report} />
      <Dependencies module={module} modules={modules} reports={reports} />
    </>
  );
}
