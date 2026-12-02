import type { Metric, ModuleStatusReport } from "@devmoter/contracts";
import type { ModuleDefinition } from "@devmoter/module-registry";
import { Icon, Meter, type IconName } from "@devmoter/ui";
import { useI18n } from "../../i18n/I18nProvider.tsx";
import type { OverviewState } from "../../hooks/useOverview.ts";
import type { MessageKey } from "../../i18n/messages.ts";
import { securitySummary } from "../security/summary.ts";
import { buildCompactStatusSummary } from "./summary.ts";

function Tile({ icon, label, value, detail, children }: { icon: IconName; label: string; value: string; detail?: string; children?: React.ReactNode }) {
  return (
    <div className="dm-tile">
      <div className="dm-tile__label">
        <Icon name={icon} size={16} />
        <span>{label}</span>
      </div>
      <div className="dm-tile__value">{value}</div>
      {children}
      {detail ? <div className="dm-tile__detail">{detail}</div> : null}
    </div>
  );
}

export function SystemOverview({ overview, modules }: { overview: OverviewState; modules: readonly ModuleDefinition[] }) {
  const { t, formatBytes, formatTime } = useI18n();
  const { data, connection } = overview;
  const hostValue = connection === "connected" ? t("overview.connected") : connection === "connecting" ? t("overview.connecting") : t("overview.disconnected");
  const kindOf = (report: ModuleStatusReport) => modules.find((module) => module.id === report.id)?.kind;
  const serviceReports = data?.modules.filter((report) => kindOf(report) === "service") ?? [];
  const libraryCount = data?.modules.filter((report) => kindOf(report) === "library").length ?? 0;
  const runningServices = serviceReports.filter((report) => report.state === "running").length;
  const compactSummary = buildCompactStatusSummary(data, modules);

  const metric = (icon: IconName, label: string, value: Metric | undefined) => {
    if (!value) return <Tile icon={icon} label={label} value={t("overview.disconnected")} />;
    if (value.state !== "ok") {
      return <Tile icon={icon} label={label} value={value.reason === "sampling" ? t("overview.sampling") : t("overview.unavailable")} />;
    }
    const detail = value.usedBytes !== undefined && value.totalBytes !== undefined
      ? t("overview.of", { used: formatBytes(value.usedBytes), total: formatBytes(value.totalBytes) })
      : undefined;
    return (
      <Tile icon={icon} label={label} value={`${value.percent}%`} detail={detail}>
        <Meter value={value.percent} label={label} />
      </Tile>
    );
  };

  return (
    <section className="dm-section" aria-labelledby="overview-title">
      <div className="dm-section__head">
        <h2 id="overview-title">{t("overview.title")}</h2>
        {overview.updatedAt ? <span className="dm-muted">{t("common.lastUpdated", { time: formatTime(overview.updatedAt) })}</span> : null}
      </div>
      <div className="dm-tiles">
        <Tile icon="layers" label={t("overview.version")} value={data?.home.version ?? __HOME_VERSION__} />
        <Tile icon="server" label={t("overview.host")} value={hostValue} />
        <Tile
          icon="lock"
          label={t("overview.local")}
          value={data ? (data.home.bind.loopbackOnly ? t("overview.loopback") : t("overview.notLoopback")) : t("overview.unavailable")}
          detail={data && data.home.bind.port ? `${data.home.bind.host}:${data.home.bind.port}` : undefined}
        />
        <Tile
          icon="activity"
          label={t("overview.modules")}
          value={data ? t("overview.modulesValue", { running: runningServices, total: serviceReports.length }) : t("overview.unavailable")}
          detail={data ? t("overview.modulesDetail", { libraries: libraryCount }) : undefined}
        />
        <Tile icon="shield" label={t("overview.security")} value={t(OVERVIEW_SECURITY[securitySummary(data?.security)])} />
        {metric("cpu", t("overview.cpu"), data?.system.cpu)}
        {metric("memory", t("overview.memory"), data?.system.memory)}
        {metric("disk", t("overview.storage"), data?.system.storage)}
      </div>
      <div className="dm-summary-bar" role="region" aria-label={t("overview.summary.title")}>
        <div className="dm-summary-bar__item">
          <span className="dm-summary-bar__label">{t("overview.summary.sessions")}</span>
          <span className="dm-summary-bar__value">
            {compactSummary.sessions.state === "reported"
              ? t("overview.summary.sessionsCount", { active: compactSummary.sessions.active, total: compactSummary.sessions.total })
              : t("overview.summary.unreported")}
          </span>
        </div>
        <div className="dm-summary-bar__item">
          <span className="dm-summary-bar__label">{t("overview.summary.tasks")}</span>
          <span className="dm-summary-bar__value">
            {compactSummary.tasks.state === "reported"
              ? t("overview.summary.sessionsCount", { active: compactSummary.tasks.active, total: compactSummary.tasks.total })
              : t("overview.summary.unreported")}
          </span>
        </div>
        <div className="dm-summary-bar__item">
          <span className="dm-summary-bar__label">{t("overview.summary.apps")}</span>
          <span className="dm-summary-bar__value">
            {compactSummary.apps.state === "reported"
              ? `${t("overview.summary.appsCount", { running: compactSummary.apps.running, total: compactSummary.apps.total })}${
                  compactSummary.apps.error > 0 ? ` (${t("overview.summary.appsError", { error: compactSummary.apps.error })})` : ""
                }`
              : t("overview.summary.unreported")}
          </span>
        </div>
      </div>
    </section>
  );
}

const OVERVIEW_SECURITY: Record<ReturnType<typeof securitySummary>, MessageKey> = {
  unavailable: "overview.unavailable",
  "not-connected": "overview.securityUnknown",
  unreachable: "overview.securityUnreachable",
  partial: "overview.securityPartial",
  attention: "overview.securityAttention",
  ok: "overview.securityOk"
};
