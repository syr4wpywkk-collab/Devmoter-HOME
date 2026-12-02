import type { ModuleStatusReport } from "@devmoter/contracts";
import type { ModuleDefinition } from "@devmoter/module-registry";
import { Icon, StatusBadge } from "@devmoter/ui";
import { useI18n } from "../../i18n/I18nProvider.tsx";
import type { MessageKey } from "../../i18n/messages.ts";
import { moduleLocalWorkspaceLink, nativeFastLink, routeHref } from "../../hooks/route.ts";
import { reasonKey, STATE_TONE, stateLabelKey } from "./status.ts";
import type { Connection } from "../../hooks/useOverview.ts";
import { readModuleIntegration } from "../integration/model.ts";

export function ModuleCard({ module, report, connection }: { module: ModuleDefinition; report: ModuleStatusReport | undefined; connection: Connection }) {
  const { t, text, locale } = useI18n();
  const localUrl = moduleLocalWorkspaceLink(module.id, report?.openUrl, location.hostname);
  const fullFast = module.id === "fast" && connection === "connected" ? nativeFastLink(report, location.hostname) : null;
  const reason = t(reasonKey(report, connection), { env: module.health?.urlEnv ?? "" });
  const integration = readModuleIntegration(report);
  const stateKey = module.kind === "library" && report?.reason === "no-runtime" ? "state.library" as MessageKey : stateLabelKey(report, connection);
  const summaryEndpoint = integration.endpointStates?.summary;
  const integrationLabel = module.kind === "library"
    ? t("integration.libraryRuntime")
    : integration.summary
    ? t(`integration.state.${integration.summary.state}` as MessageKey)
    : integration.invalid.length
      ? t("integration.invalidShort")
      : summaryEndpoint?.state === "not_declared"
        ? t("integration.endpointBadge.notDeclared")
        : summaryEndpoint?.state === "unauthorized"
          ? t("integration.endpointBadge.authFailed")
          : summaryEndpoint && summaryEndpoint.state !== "available"
            ? t("integration.endpointBadge.fetchFailed")
            : integration.reported
              ? t("integration.reportedShort")
              : t("integration.notReportedShort");
  return (
    <article className="dm-card dm-module-card" aria-labelledby={`module-${module.id}`}>
      <div className="dm-module-card__head">
        <span className="dm-module-card__icon">
          <Icon name={module.icon} size={22} />
        </span>
        <StatusBadge tone={STATE_TONE[report?.state ?? "unknown"]} label={t(stateKey)} title={reason} />
      </div>
      <h3 id={`module-${module.id}`}>{module.name}</h3>
      <p className="dm-module-card__desc">{text(module.description)}</p>
      <p className="dm-module-card__reason">{reason}</p>
      {report ? <p className="dm-module-card__integration"><span>{t("integration.summary")}</span><span>{integrationLabel}</span></p> : null}
      <div className="dm-module-card__foot">
        <span className="dm-muted">
          {t("launcher.version")} {report?.version ?? t("launcher.versionUnknown")}
        </span>
        <div className="dm-module-card__actions">
          {module.id === "devagent" && report?.state === "running" ? (
            <a className="dm-button dm-button--primary" href="/apps/agent/">{t("launcher.openWorkspace")}</a>
          ) : null}
          {fullFast ? <a className="dm-button dm-button--primary" href={fullFast} target="_blank" rel="noopener noreferrer">{locale === "ja" ? "FAST 完全版を開く" : "Open full FAST"}</a> : null}
          {module.id !== "fast" && report?.state === "running" && localUrl ? (
            <details>
              <summary className="dm-muted">{t("launcher.openLocal")}</summary>
              <a className="dm-button" href={localUrl} target="_blank" rel="noopener noreferrer">
                {t("launcher.openLocal")} <Icon name="external" size={16} />
              </a>
            </details>
          ) : null}
          {module.id === "wrapper" && report?.state === "running" ? (
            <a className="dm-button dm-button--primary" href="/apps/wrapper/">{t("launcher.openWrapperWorkspace")}</a>
          ) : null}
          <a className="dm-button" href={routeHref(module.nav)}>
            {t("launcher.openInHome")}
            <Icon name="arrowRight" size={16} />
          </a>
        </div>
      </div>
    </article>
  );
}

export function ModuleLauncher({ modules, reports, connection }: { modules: readonly ModuleDefinition[]; reports: readonly ModuleStatusReport[] | undefined; connection: Connection }) {
  const { t } = useI18n();
  return (
    <section className="dm-section" aria-labelledby="launcher-title">
      <div className="dm-section__head">
        <h2 id="launcher-title">{t("launcher.title")}</h2>
      </div>
      <div className="dm-launcher">
        {modules.map((module) => (
          <ModuleCard key={module.id} module={module} report={reports?.find((r) => r.id === module.id)} connection={connection} />
        ))}
      </div>
    </section>
  );
}
