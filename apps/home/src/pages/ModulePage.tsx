import type { HomeAuthStatus, ModuleStatusReport } from "@devmoter/contracts";
import type { ModuleDefinition } from "@devmoter/module-registry";
import { Icon, StatusBadge } from "@devmoter/ui";
import { useI18n } from "../i18n/I18nProvider.tsx";
import type { MessageKey } from "../i18n/messages.ts";
import { reasonKey, STATE_TONE, stateLabelKey } from "../features/launcher/status.ts";
import { fastBasicLaunchState } from "../features/integration/fast-basic-availability.ts";
import { FastWorkspace } from "../features/integration/FastWorkspace.tsx";
import { ModuleIntegrationPanel } from "../features/integration/ModuleIntegrationPanel.tsx";
import { isApiOnlyModule, moduleLocalWorkspaceLink, nativeFastLink } from "../hooks/route.ts";
import type { Connection } from "../hooks/useOverview.ts";

export function ModulePage({ module, report, modules, reports, connection, auth }: { module: ModuleDefinition; report: ModuleStatusReport | undefined; modules: readonly ModuleDefinition[]; reports: readonly ModuleStatusReport[] | undefined; connection: Connection; auth?: HomeAuthStatus | null }) {
  const { t, text, formatTime, locale } = useI18n();
  const isFast = module.id === "fast";
  const localUrl = moduleLocalWorkspaceLink(module.id, report?.openUrl, location.hostname);
  const nativeUrl = isFast ? nativeFastLink(report, location.hostname) : null;
  const basic = fastBasicLaunchState(report, location.origin, connection);
  const basicLabel = (locale === "ja" ? {
    ready: "利用可能",
    disabled: "FAST試験版は無効です。", "configuration-required": "FAST試験版の接続設定を確認してください。",
    "bundle-missing": "FAST試験版のビルドが必要です。", "wrong-origin": "現在の入口ではFAST試験版を利用できません。",
    unavailable: "FASTが稼働していないか、状態を確認できません。"
  } : {
    ready: "Available",
    disabled: "FAST Basic is disabled.", "configuration-required": "Check FAST Basic connection settings.",
    "bundle-missing": "The FAST Basic bundle needs to be built.", "wrong-origin": "FAST Basic is unavailable at this origin.",
    unavailable: "FAST is not running or its state is unknown."
  })[basic];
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
          {isFast ? (<><dt>{t("module.uiStatus")}</dt><dd>{basicLabel}</dd></>) : null}
          {!isFast && report ? (<><dt>{t("module.checkedAt")}</dt><dd>{formatTime(report.checkedAt)}</dd></>) : null}
        </dl>
        {module.id === "devagent" && report?.state === "running" ? (
          <p><a className="dm-button dm-button--primary" href="/apps/agent/">{t("launcher.openWorkspace")}</a></p>
        ) : null}
        {isApiOnlyModule(module.id) ? (
          <p className="dm-muted">{locale === "ja" ? "API専用サービスです。この管理画面で接続状態を確認できます。" : "API-only service. Check its connection status on this page."}</p>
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
      {isFast && !nativeUrl ? <p className="dm-muted">{locale === "ja"
        ? "FAST完全版への接続先が利用できません。遠隔端末では管理者がFAST専用HTTPSホストを設定する必要があります。Tailscaleの場合はホストで devmoter fast-tailnet を利用してください。以下の基本操作・試験版は完全版の代替ではありません。"
        : "Full FAST is unavailable at this entry. Remote access requires a separate HTTPS host with FAST authentication. For Tailscale, use devmoter fast-tailnet on the host. Basic operations below are not the full workspace."}{" "}
        {report?.reason === "endpoint-not-configured" ? <a href="#/help">{t("workspace.fast.openHelp")}</a> : null}</p> : null}
      {module.id === "fast" ? <><p>{basic === "ready" ?
        <a className="dm-button" href="/apps/fast/">{t("launcher.fastBasicExperimental")}</a> :
        <span className="dm-muted">{basicLabel}</span>}</p><FastWorkspace auth={auth} /></> : null}
      <ModuleIntegrationPanel module={module} report={report} modules={modules} reports={reports} connection={connection} />
    </section>
  );
}
