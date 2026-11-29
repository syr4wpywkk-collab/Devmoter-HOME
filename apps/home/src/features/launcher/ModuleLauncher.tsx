import type { ModuleStatusReport } from "@devmoter/contracts";
import type { ModuleDefinition } from "@devmoter/module-registry";
import { Icon, StatusBadge } from "@devmoter/ui";
import { useI18n } from "../../i18n/I18nProvider.tsx";
import { routeHref } from "../../hooks/route.ts";
import { reasonKey, STATE_TONE, stateLabelKey } from "./status.ts";

export function ModuleCard({ module, report }: { module: ModuleDefinition; report: ModuleStatusReport | undefined }) {
  const { t, text } = useI18n();
  const reason = t(reasonKey(report), { env: module.health?.urlEnv ?? "" });
  return (
    <article className="dm-card dm-module-card" aria-labelledby={`module-${module.id}`}>
      <div className="dm-module-card__head">
        <span className="dm-module-card__icon">
          <Icon name={module.icon} size={22} />
        </span>
        <StatusBadge tone={STATE_TONE[report?.state ?? "unknown"]} label={t(stateLabelKey(report))} title={reason} />
      </div>
      <h3 id={`module-${module.id}`}>{module.name}</h3>
      <p className="dm-module-card__desc">{text(module.description)}</p>
      <p className="dm-module-card__reason">{reason}</p>
      <div className="dm-module-card__foot">
        <span className="dm-muted">
          {t("launcher.version")} {report?.version ?? t("launcher.versionUnknown")}
        </span>
        <div className="dm-module-card__actions">
          {report?.state === "running" && report.openUrl ? (
            <a className="dm-button dm-button--primary" href={report.openUrl} target="_blank" rel="noopener noreferrer">
              {t("launcher.open")}
              <Icon name="external" size={16} />
            </a>
          ) : null}
          <a className="dm-button" href={routeHref(module.nav)}>
            {t("launcher.details")}
            <Icon name="arrowRight" size={16} />
          </a>
        </div>
      </div>
    </article>
  );
}

export function ModuleLauncher({ modules, reports }: { modules: readonly ModuleDefinition[]; reports: readonly ModuleStatusReport[] | undefined }) {
  const { t } = useI18n();
  return (
    <section className="dm-section" aria-labelledby="launcher-title">
      <div className="dm-section__head">
        <h2 id="launcher-title">{t("launcher.title")}</h2>
      </div>
      <div className="dm-launcher">
        {modules.map((module) => (
          <ModuleCard key={module.id} module={module} report={reports?.find((r) => r.id === module.id)} />
        ))}
      </div>
    </section>
  );
}
