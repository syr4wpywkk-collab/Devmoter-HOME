import type { ModuleStatusReport } from "@devmoter/contracts";
import type { ModuleDefinition } from "@devmoter/module-registry";
import { Icon, StatusBadge } from "@devmoter/ui";
import { useI18n } from "../i18n/I18nProvider.tsx";
import type { MessageKey } from "../i18n/messages.ts";
import { reasonKey, STATE_TONE, stateLabelKey } from "../features/launcher/status.ts";
import { FastWorkspace } from "../features/integration/FastWorkspace.tsx";
import { ModuleIntegrationPanel } from "../features/integration/ModuleIntegrationPanel.tsx";
import { isApiOnlyModule, moduleLocalWorkspaceLink, nativeFastLink } from "../hooks/route.ts";
import type { Connection } from "../hooks/useOverview.ts";

export function ModulePage({ module, report, modules, reports, connection }: { module: ModuleDefinition; report: ModuleStatusReport | undefined; modules: readonly ModuleDefinition[]; reports: readonly ModuleStatusReport[] | undefined; connection: Connection }) {
  const { t, text, formatTime, locale } = useI18n();
  const isFast = module.id === "fast";
  const localUrl = moduleLocalWorkspaceLink(module.id, report?.openUrl, location.hostname);
  const nativeUrl = isFast ? nativeFastLink(report, location.hostname) : null;
  return (
    <section className="dm-section" aria-labelledby="module-title">
      <div className="dm-page-head">
        <span className="dm-module-card__icon"><Icon name={module.icon} size={26} /></span>
        <div>
          <h1 id="module-title">{module.name}</h1>
          {!isFast ? <p className="dm-muted">{text(module.description)}</p> : null}
        </div>
      </div>
      <div className="dm-card">
        <dl className="dm-facts">
          <dt>{t("module.status")}</dt>
          <dd>
            <StatusBadge tone={STATE_TONE[report?.state ?? "unknown"]} label={t(module.kind === "library" && report?.reason === "no-runtime" ? "state.library" as MessageKey : stateLabelKey(report, connection))} />{" "}
            <span className="dm-muted">{t(reasonKey(report, connection), { env: module.health?.urlEnv ?? "" })}</span>
          </dd>
          <dt>{t("launcher.version")}</dt>
          <dd>{report?.version ?? t("launcher.versionUnknown")}</dd>
          {!isFast ? (
            <>
              <dt>{t("module.kind")}</dt>
              <dd>{t(`kind.${module.kind}` as MessageKey)}</dd>
            </>
          ) : null}
          <dt>{t("module.directory")}</dt>
          <dd><code>{module.directory}</code></dd>
          {!isFast && report ? (<><dt>{t("module.checkedAt")}</dt><dd>{formatTime(report.checkedAt)}</dd></>) : null}
        </dl>
        {module.id === "devagent" && report?.state === "running" ? (
          <p><a className="dm-button dm-button--primary" href="/apps/agent/">{t("launcher.openWorkspace")}</a></p>
        ) : null}
        {isApiOnlyModule(module.id) ? (
          <p className="dm-muted">{locale === "ja" ? "API専用サービスです。このHOME管理画面で状態を確認してください。未起動の場合はホストで devmoter status を確認し、必要に応じて devmoter を実行してください。" : "API-only service. Check its status on this HOME management page. If stopped, run devmoter status on the host and devmoter if needed."}</p>
        ) : nativeUrl ? (
          <a className="dm-button dm-button--primary" href={nativeUrl} target="_blank" rel="noopener noreferrer">{locale === "ja" ? "FAST 完全版を開く" : "Open full FAST"} <Icon name="external" size={16} /></a>
        ) : report?.state === "running" && localUrl ? (
          <details>
            <summary className="dm-muted">{t("launcher.openLocal")}</summary>
            <a className="dm-button" href={localUrl} target="_blank" rel="noopener noreferrer">
              {t("launcher.openLocal")} <Icon name="external" size={16} />
            </a>
          </details>
        ) : report?.state === "running" && report.openUrl && module.id !== "devagent" ? (
          <p className="dm-muted">{t("launcher.remoteNativePending")}</p>
        ) : null}
      </div>
      {module.id === "fast" ? <><p><a className="dm-button" href="/apps/fast/">{t("launcher.fastBasicExperimental")}</a></p><FastWorkspace /></> : null}
      <ModuleIntegrationPanel module={module} report={report} modules={modules} reports={reports} connection={connection} />
    </section>
  );
}
