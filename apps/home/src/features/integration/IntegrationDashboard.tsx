import type { ModuleStatusReport, SecurityPosture } from "@devmoter/contracts";
import type { ModuleDefinition } from "@devmoter/module-registry";
import { Icon, StatusBadge, type StatusTone } from "@devmoter/ui";
import { useI18n } from "../../i18n/I18nProvider.tsx";
import type { MessageKey } from "../../i18n/messages.ts";
import type { Connection } from "../../hooks/useOverview.ts";
import { routeHref } from "../../hooks/route.ts";
import {
  allDependencyRows,
  devAgentTaskState,
  fastOperations,
  integrationCoverage,
  readModuleIntegration,
  securityOperations,
  wrapperAppsState,
  type DependencyRow
} from "./model.ts";
import { dependencyTone, operationalStateTone } from "./presentation.ts";

function findReport(reports: readonly ModuleStatusReport[] | undefined, id: string): ModuleStatusReport | undefined {
  return reports?.find((report) => report.id === id);
}

function stateText(row: DependencyRow, t: (key: MessageKey, vars?: Record<string, string | number>) => string): string {
  if (row.targetState === "unregistered") return t("integration.target.unregistered");
  if (row.targetState === "unreported") return t("integration.target.unreported");
  return t(`state.${row.targetState}` as MessageKey);
}

function dependencyLabel(row: DependencyRow, t: (key: MessageKey, vars?: Record<string, string | number>) => string): string {
  return t(`integration.dependency.${row.availability}` as MessageKey);
}

function Spotlight({ moduleId, title, metric, detail, tone, note }: { moduleId: string; title: string; metric: string; detail: string; tone: StatusTone; note?: string }) {
  const { t } = useI18n();
  return (
    <a className="dm-spotlight" href={routeHref(moduleId === "fast" ? "development" : moduleId === "devagent" ? "agent" : moduleId === "wrapper" ? "projects" : "security")}>
      <span className="dm-spotlight__head">
        <span>{title}</span>
        <StatusBadge tone={tone} label={note ?? metric} />
      </span>
      <strong className="dm-num">{metric}</strong>
      <span className="dm-muted">{detail}</span>
      <span className="dm-spotlight__link">{t("launcher.details")} <Icon name="arrowRight" size={14} /></span>
    </a>
  );
}

function integrationBadge(report: ModuleStatusReport | undefined, fallback: string, t: (key: MessageKey) => string): { tone: StatusTone; label: string | null } {
  const integration = readModuleIntegration(report);
  if (integration.invalid.length) return { tone: "warning", label: null };
  if (integration.summary) return { tone: operationalStateTone(integration.summary.state), label: t(`integration.state.${integration.summary.state}` as MessageKey) };
  const summaryEndpoint = integration.endpointStates?.summary;
  if (summaryEndpoint?.state === "not_declared") return { tone: "muted", label: t("integration.endpointBadge.notDeclared") };
  if (summaryEndpoint?.state === "unauthorized") return { tone: "warning", label: t("integration.endpointBadge.authFailed") };
  if (summaryEndpoint && summaryEndpoint.state !== "available") return { tone: "warning", label: t("integration.endpointBadge.fetchFailed") };
  if (integration.reported) return { tone: "neutral", label: t("integration.reportedShort") };
  return { tone: "muted", label: fallback };
}

function DashboardSpotlights({ modules, reports, security }: { modules: readonly ModuleDefinition[]; reports: readonly ModuleStatusReport[] | undefined; security: SecurityPosture | undefined }) {
  const { t } = useI18n();
  const unknown = t("integration.unknownShort");
  const moduleName = (id: string) => modules.find((module) => module.id === id)?.name ?? id;
  const integrationOf = (id: string) => readModuleIntegration(findReport(reports, id));

  const fastIntegration = integrationOf("fast");
  const fast = fastOperations(fastIntegration.summary);
  const fastBadge = integrationBadge(findReport(reports, "fast"), t("integration.notReportedShort"), t);
  const fastTone = fastIntegration.invalid.length ? "warning" : fastBadge.tone;
  const fastMetric = fast ? `${fast.sessionsActive ?? unknown}/${fast.sessionsTotal ?? unknown}` : unknown;
  const fastDetail = fast
    ? t("integration.fastDetail", { waiting: fast.runsWaitingForApproval ?? unknown, projects: fast.projectsTotal ?? unknown })
    : fastIntegration.reported ? t("integration.noDetails") : t("integration.notReported");

  const agentIntegration = integrationOf("devagent");
  const agent = devAgentTaskState(agentIntegration.summary);
  const agentBadge = integrationBadge(findReport(reports, "devagent"), t("integration.notReportedShort"), t);
  const agentMetric = agent ? `${agent.active ?? unknown}` : unknown;
  const agentDetail = agent
    ? t("integration.devagentDetail", { waiting: agent.waitingForApproval ?? unknown })
    : agentIntegration.reported ? t("integration.noDetails") : t("integration.notReported");

  const wrapperIntegration = integrationOf("wrapper");
  const wrapper = wrapperAppsState(wrapperIntegration.summary);
  const wrapperBadge = integrationBadge(findReport(reports, "wrapper"), t("integration.notReportedShort"), t);
  const wrapperMetric = wrapper ? `${wrapper.running ?? unknown}/${wrapper.total ?? unknown}` : unknown;
  const wrapperDetail = wrapper
    ? t("integration.wrapperDetail", { awaiting: wrapper.awaitingApproval ?? unknown })
    : wrapperIntegration.reported ? t("integration.noDetails") : t("integration.notReported");

  const securityIntegration = integrationOf("security-agent");
  const securityOps = securityOperations(securityIntegration.summary);
  const securityBadge = integrationBadge(findReport(reports, "security-agent"), t("integration.notReportedShort"), t);
  const legacySecurity = security?.agent === "connected"
    ? security.assessment === "ok" ? t("securityCenter.assessment.ok") : security.assessment === "attention" ? t("securityCenter.assessment.attention") : t("securityCenter.assessment.unknown")
    : security?.agent === "unreachable" ? t("securityCenter.unreachable") : t("securityCenter.notConnected");
  const securityMetric = securityOps ? `${securityOps.unresolvedIncidents ?? unknown}` : legacySecurity;
  const securityDetail = securityOps
    ? t("integration.securityDetail", { countermeasures: securityOps.activeCountermeasures ?? unknown })
    : securityIntegration.reported ? t("integration.noDetails") : t("integration.legacySecurityDetail");

  return (
    <div className="dm-spotlights">
      <Spotlight moduleId="fast" title={moduleName("fast")} metric={fastMetric} detail={fastDetail} tone={fastTone} note={fastBadge.label ?? undefined} />
      <Spotlight moduleId="devagent" title={moduleName("devagent")} metric={agentMetric} detail={agentDetail} tone={agentBadge.tone} note={agentBadge.label ?? undefined} />
      <Spotlight moduleId="wrapper" title={moduleName("wrapper")} metric={wrapperMetric} detail={wrapperDetail} tone={wrapperBadge.tone} note={wrapperBadge.label ?? undefined} />
      <Spotlight moduleId="security-agent" title={moduleName("security-agent")} metric={securityMetric} detail={securityDetail} tone={securityBadge.tone} note={securityBadge.label ?? undefined} />
    </div>
  );
}

export function IntegrationDashboard({ modules, reports, connection, security }: {
  modules: readonly ModuleDefinition[];
  reports: readonly ModuleStatusReport[] | undefined;
  connection: Connection;
  security: SecurityPosture | undefined;
}) {
  const { t } = useI18n();
  const coverage = integrationCoverage(modules, reports);
  const dependencies = allDependencyRows(modules, reports);
  const attention = dependencies.filter((row) => row.availability !== "satisfied").length;
  const coverageTone: StatusTone = coverage.invalid ? "warning" : coverage.reported === coverage.total && coverage.total > 0 ? "success" : coverage.reported > 0 ? "neutral" : "muted";
  const name = (id: string) => modules.find((module) => module.id === id)?.name ?? id;

  return (
    <section className="dm-section" aria-labelledby="integration-title">
      <div className="dm-section__head">
        <h2 id="integration-title">{t("integration.title")}</h2>
        {connection === "connecting" ? <span className="dm-muted">{t("integration.loading")}</span> : null}
        {connection === "disconnected" ? <StatusBadge tone="danger" label={t("overview.disconnected")} /> : null}
      </div>
      <div className="dm-integration-grid">
        <article className="dm-card dm-integration-coverage">
          <div className="dm-card-title-row">
            <h3>{t("integration.coverage")}</h3>
            <StatusBadge tone={coverageTone} label={t("integration.coverageBadge", { reported: coverage.reported, total: coverage.total })} />
          </div>
          <p className="dm-integration-coverage__value dm-num">{coverage.reported} / {coverage.total}</p>
          <p className="dm-muted">{t("integration.coverageDetail", { total: coverage.total, unreported: coverage.unreported, invalid: coverage.invalid, libraries: coverage.libraries })}</p>
          {coverage.reported < coverage.total ? <p className="dm-muted">{t("integration.homeApiPending")}</p> : null}
        </article>
        <article className="dm-card dm-integration-operations">
          <div className="dm-card-title-row">
            <h3>{t("integration.operationsTitle")}</h3>
          </div>
          <DashboardSpotlights modules={modules} reports={reports} security={security} />
        </article>
      </div>
      <article className="dm-card dm-dependency-map">
        <div className="dm-card-title-row">
          <h3>{t("integration.dependencyMap")}</h3>
          {attention ? <StatusBadge tone="warning" label={t("integration.dependencyAttention", { count: attention })} /> : <StatusBadge tone="success" label={t("integration.dependenciesSatisfied")} />}
        </div>
        {dependencies.length ? (
          <ul className="dm-dependency-list">
            {dependencies.map((row) => (
              <li key={`${row.moduleId}->${row.dependencyId}`}>
                <span className="dm-dependency-list__path">
                  <strong>{name(row.moduleId)}</strong>
                  <Icon name="arrowRight" size={14} />
                  <span>{name(row.dependencyId)}</span>
                </span>
                <span className="dm-dependency-list__meta">
                  <code>{row.versionRange}</code>
                  {row.targetVersion && row.versionRange !== row.targetVersion && row.versionRange !== `^${row.targetVersion}` ? <code>{row.targetVersion}</code> : null}
                  <span className="dm-muted">{stateText(row, t)}</span>
                  <span className="dm-pill">{row.optional ? t("integration.dependencyOptional") : t("integration.dependencyRequired")}</span>
                </span>
                <StatusBadge tone={dependencyTone(row)} label={dependencyLabel(row, t)} />
              </li>
            ))}
          </ul>
        ) : (
          <p className="dm-muted">{t("integration.noDependencies")}</p>
        )}
      </article>
    </section>
  );
}
