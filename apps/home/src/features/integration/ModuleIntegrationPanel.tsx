import type { ModuleStatusReport } from "@devmoter/contracts";
import type { ModuleDefinition } from "@devmoter/module-registry";
import { StatusBadge } from "@devmoter/ui";
import { useI18n } from "../../i18n/I18nProvider.tsx";
import type { MessageKey } from "../../i18n/messages.ts";
import type { Connection } from "../../hooks/useOverview.ts";
import { capabilityListModel, integrationEndpointIssueGroups, libraryConsumerVerification, libraryLoadState, readModuleIntegration, type IntegrationEndpointKey, type IntegrationEndpointStatus, type ModuleIntegrationReports } from "./model.ts";
import { declaredCapabilityTone, healthTone, operationalStateTone, readinessTone, runtimeCapabilityTone } from "./presentation.ts";
import { ModuleOperationsView } from "./operations.tsx";

type Translate = (key: MessageKey, vars?: Record<string, string | number>) => string;

function endpointDetail(endpoint: IntegrationEndpointStatus, t: Translate): string | null {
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

function endpointLabel(key: IntegrationEndpointKey, t: Translate): string {
  if (key === "health") return t("integration.health");
  if (key === "readiness") return t("integration.readiness");
  if (key === "summary") return t("integration.summary");
  return t("integration.capabilities");
}

function IntegrationStatus({ module, report, modules, reports, connection, integration }: { module: ModuleDefinition; report: ModuleStatusReport | undefined; modules: readonly ModuleDefinition[]; reports: readonly ModuleStatusReport[] | undefined; connection: Connection; integration: ModuleIntegrationReports }) {
  const { t, formatTime, locale } = useI18n();
  const summaryState = integration.summary?.state ?? null;
  const badge = !report
    ? { tone: "muted" as const, label: connection === "connecting" ? t("integration.loading") : t("integration.notReportedShort") }
    : integration.invalid.length
      ? { tone: "warning" as const, label: t("integration.invalidShort") }
      : module.kind !== "service"
        ? { tone: "neutral" as const, label: t(`kind.${module.kind}` as MessageKey) }
        : integration.reported
          ? { tone: "success" as const, label: t("integration.reportedShort") }
          : { tone: "muted" as const, label: t("integration.notReportedShort") };
  const issueGroups = module.kind === "service" ? integrationEndpointIssueGroups(integration) : [];
  const listFormat = new Intl.ListFormat(locale, { style: "short", type: "conjunction" });

  return (
    <>
      <div className="dm-card-title-row">
        <h2 id="module-integration-status-title">{t("integration.statusTitle")}</h2>
        <StatusBadge tone={badge.tone} label={badge.label} />
      </div>
      {!report ? (
        <p className="dm-muted">{connection === "connecting" ? t("integration.loadingDetail") : t("integration.noModuleReport")}</p>
      ) : !integration.provided && module.kind === "service" ? (
        <p className="dm-muted">{t("integration.notProvided")}</p>
      ) : !integration.reported && module.kind === "service" && issueGroups.length === 0 ? (
        <p className="dm-muted">{t("integration.noValidReports")}</p>
      ) : null}
      {integration.invalid.length ? <p className="dm-inline-warning">{t("integration.invalid", { fields: integration.invalid.join(", ") })}</p> : null}
      {module.kind === "library" ? <p className="dm-muted">{t("integration.libraryNote")}</p> : null}
      {module.kind === "sources-only" ? <p className="dm-muted">{t("integration.sourcesNote")}</p> : null}
      {issueGroups.length ? (
        <ul className="dm-status-notes">
          {issueGroups.map((group) => {
            const detail = endpointDetail(group.endpoint, t);
            if (!detail) return null;
            return (
              <li key={`${group.endpoint.state}-${group.endpoint.errorCode ?? "none"}-${group.endpoint.status ?? "none"}`}>
                <strong>{listFormat.format(group.endpoints.map((key) => endpointLabel(key, t)))}:</strong>
                <span>{detail}</span>
              </li>
            );
          })}
        </ul>
      ) : null}
      <dl className="dm-facts">
        {module.kind === "service" ? (
          <>
            <dt>{t("integration.health")}</dt>
            <dd>
              <StatusBadge tone={healthTone(integration.health?.status)} label={t(endpointBadgeKey(integration, "health", `integration.health.${integration.health?.status ?? "unknown"}` as MessageKey))} />
              {integration.health ? <span className="dm-muted"> {formatTime(integration.health.checkedAt)}</span> : null}
            </dd>
            <dt>{t("integration.readiness")}</dt>
            <dd>
              <StatusBadge tone={readinessTone(integration.readiness?.status)} label={t(endpointBadgeKey(integration, "readiness", `integration.readiness.${integration.readiness?.status ?? "unknown"}` as MessageKey))} />
              {integration.readiness ? <span className="dm-muted"> {formatTime(integration.readiness.checkedAt)}</span> : null}
            </dd>
            <dt>{t("integration.summary")}</dt>
            <dd>
              <StatusBadge tone={operationalStateTone(summaryState)} label={t(endpointBadgeKey(integration, "summary", `integration.state.${summaryState ?? "unreported"}` as MessageKey))} />
              {integration.summary ? <span className="dm-muted"> {formatTime(integration.summary.generatedAt)}</span> : null}
            </dd>
          </>
        ) : null}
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
    </>
  );
}

function ReadinessChecks({ integration }: { integration: ModuleIntegrationReports }) {
  const { t } = useI18n();
  const readiness = integration.readiness;
  if (!readiness) return null;
  return (
    <div className="dm-status-subsection">
      <h3>{t("integration.readinessChecks")}</h3>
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

function Capabilities({ module, integration }: { module: ModuleDefinition; integration: ModuleIntegrationReports }) {
  const { t, text } = useI18n();
  const list = capabilityListModel(module, integration);
  if (!list.runtimeReported && list.declaredRows.length === 0) return null;
  const count = list.runtimeReported
    ? list.declaredOnlyCount
      ? t("integration.capabilityCount.runtimeWithDeclared", { runtime: list.runtimeRows.length, declared: list.declaredOnlyCount })
      : t("integration.capabilityCount.runtime", { count: list.runtimeRows.length })
    : t("integration.capabilityCount.declared", { count: list.declaredRows.length });
  return (
    <details className="dm-status-subsection dm-capability-details" open={list.runtimeReported}>
      <summary>
        <span>{t("integration.capabilities")}</span>
        <span className="dm-muted">{count}</span>
      </summary>
      {list.runtimeReported ? (
        list.runtimeRows.length ? (
          <ul className="dm-capability-list">
            {list.runtimeRows.map((row) => (
              <li key={row.id}>
                <div className="dm-capability-list__main">
                  <span>{row.label ? text(row.label) : <code>{row.id}</code>}</span>
                  {row.label ? <code>{row.id}</code> : null}
                  {row.detail ? <small>{row.detail}</small> : null}
                </div>
                <div className="dm-capability-list__badges">
                  <span className="dm-capability-badge">
                    <em>{t("integration.runtime")}</em>
                    <StatusBadge tone={runtimeCapabilityTone(row.runtime)} label={t(`integration.capability.${row.runtime ?? "unreported"}` as MessageKey)} />
                  </span>
                  {row.declared !== "available" ? (
                    <span className="dm-capability-badge">
                      <em>{t("integration.declared")}</em>
                      <StatusBadge tone={declaredCapabilityTone(row.declared)} label={t(`integration.declaredStatus.${row.declared ?? "unregistered"}` as MessageKey)} />
                    </span>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        ) : <p className="dm-muted">{t("integration.noRuntimeCapabilities")}</p>
      ) : (
        <ul className="dm-capability-list dm-capability-list--declared">
          {list.declaredRows.map((row) => (
            <li key={row.id}>
              <div className="dm-capability-list__main">
                <span>{row.label ? text(row.label) : <code>{row.id}</code>}</span>
                {row.label ? <code>{row.id}</code> : null}
              </div>
              {row.declared !== "available" ? (
                <div className="dm-capability-list__badges">
                  <StatusBadge tone={declaredCapabilityTone(row.declared)} label={t(`integration.declaredStatus.${row.declared ?? "unregistered"}` as MessageKey)} />
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </details>
  );
}

function OperationalDetails({ module, integration }: { module: ModuleDefinition; integration: ModuleIntegrationReports }) {
  const summary = integration.summary;
  if (!summary) return null;
  return (
    <>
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
    </>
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
  const integration = readModuleIntegration(report);
  return (
    <section className="dm-card dm-module-status" aria-labelledby="module-integration-status-title">
      <IntegrationStatus module={module} report={report} modules={modules} reports={reports} connection={connection} integration={integration} />
      {includeOperations ? <OperationalDetails module={module} integration={integration} /> : null}
      <ReadinessChecks integration={integration} />
      <Capabilities module={module} integration={integration} />
    </section>
  );
}
