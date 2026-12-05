import type { HomeOverview, ModuleStatusReport, SystemEvent } from "@devmoter/contracts";
import type { ModuleDefinition } from "@devmoter/module-registry";
import { Icon, StatusBadge, type IconName, type StatusTone } from "@devmoter/ui";
import { useI18n } from "../../i18n/I18nProvider.tsx";
import type { MessageKey } from "../../i18n/messages.ts";
import type { Connection } from "../../hooks/useOverview.ts";
import { routeHref } from "../../hooks/route.ts";
import { devAgentTaskState, fastOperations, readModuleIntegration } from "../integration/model.ts";
import { activityFeedState, moduleReasonEnv, type ActivityFeedState } from "./model.ts";

// Events are rendered from fixed codes only; HOME never receives raw upstream logs.
export function useEventText(modules: readonly ModuleDefinition[]) {
  const { t } = useI18n();
  return (event: SystemEvent) => {
    const name = modules.find((m) => m.id === event.moduleId)?.name ?? event.moduleId ?? "";
    return t(`event.${event.code}` as MessageKey, {
      name,
      from: event.from ? t(`state.${event.from}` as MessageKey) : "-",
      to: event.to ? t(`state.${event.to}` as MessageKey) : "-"
    });
  };
}

function Feed({ icon, title, children }: { icon: IconName; title: string; children: React.ReactNode }) {
  return (
    <div className="dm-feed">
      <h3 className="dm-feed__title">
        <Icon name={icon} size={16} />
        {title}
      </h3>
      {children}
    </div>
  );
}

function ActivityNotice({ tone, label, detail, fact }: { tone: StatusTone; label: string; detail: string; fact?: string | null }) {
  return (
    <div className="dm-activity-note">
      <div><StatusBadge tone={tone} label={label} /></div>
      <p>{detail}</p>
      {fact ? <p className="dm-activity-note__fact">{fact}</p> : null}
    </div>
  );
}

export function RecentActivity({ data, modules, limit = 6, connection, compact = false }: {
  data: HomeOverview | null;
  modules: readonly ModuleDefinition[];
  limit?: number;
  connection: Connection;
  compact?: boolean;
}) {
  const { t, formatTime } = useI18n();
  const eventText = useEventText(modules);
  const unknown = t("integration.unknownShort");
  const hasOverview = data !== null;

  const reasonText = (report: ModuleStatusReport) =>
    t(`reason.${report.reason}` as MessageKey, { env: moduleReasonEnv(report, modules) });

  const moduleFact = (report: ModuleStatusReport | undefined) => report
    ? t("activity.moduleState", {
      state: t(`state.${report.state}` as MessageKey),
      reason: reasonText(report)
    })
    : null;

  const emptyNotice = (detailKey: MessageKey, fact?: string | null) => (
    <ActivityNotice tone="neutral" label={t("activity.emptyShort")} detail={t(detailKey)} fact={fact} />
  );

  const noticeFor = (state: Exclude<ActivityFeedState, "reported">, report: ModuleStatusReport | undefined, moduleName: string, emptyKey: MessageKey) => {
    const fact = moduleFact(report);
    if (state === "loading") return <ActivityNotice tone="muted" label={t("activity.loading")} detail={t("activity.loadingDetail")} />;
    if (state === "offline") return <ActivityNotice tone="danger" label={t("activity.offline")} detail={t("activity.offlineDetail")} />;
    if (state === "module-unreported") return <ActivityNotice tone="muted" label={t("integration.notReportedShort")} detail={t("activity.moduleUnreported", { module: moduleName })} />;
    if (state === "invalid-summary") return <ActivityNotice tone="warning" label={t("integration.invalidShort")} detail={t("activity.invalidSummary", { module: moduleName })} fact={fact} />;
    if (state === "summary-unreported") return <ActivityNotice tone="muted" label={t("integration.notReportedShort")} detail={t("activity.summaryUnreported", { module: moduleName })} fact={fact} />;
    if (state === "field-unreported") return <ActivityNotice tone="muted" label={t("integration.notReportedShort")} detail={t("activity.fieldUnreported", { module: moduleName })} fact={fact} />;
    return emptyNotice(emptyKey, fact);
  };

  const currentStateWarning = (report: ModuleStatusReport | undefined) => {
    if (!report || report.state === "running") return null;
    return <p className="dm-activity-current">{t("activity.currentState", {
      state: t(`state.${report.state}` as MessageKey),
      reason: reasonText(report)
    })}</p>;
  };

  const moduleName = (id: string) => modules.find((module) => module.id === id)?.name ?? id;
  const moduleFeed = ({ moduleId, report, fieldReported, empty, emptyKey, children }: {
    moduleId: string;
    report: ModuleStatusReport | undefined;
    fieldReported: boolean;
    empty: boolean;
    emptyKey: MessageKey;
    children: React.ReactNode;
  }) => {
    const state = activityFeedState({ connection, hasOverview, report, fieldReported, empty });
    if (state !== "reported") return noticeFor(state, report, moduleName(moduleId), emptyKey);
    return <>{children}{currentStateWarning(report)}</>;
  };

  const effectiveLimit = compact ? Math.min(limit, 3) : limit;
  const eventList = (events: SystemEvent[], emptyKey: MessageKey) => {
    if (connection === "connecting" && !hasOverview) return <ActivityNotice tone="muted" label={t("activity.loading")} detail={t("activity.loadingDetail")} />;
    if (!data) return <ActivityNotice tone="danger" label={t("activity.offline")} detail={t("activity.offlineDetail")} />;
    if (events.length === 0) return emptyNotice(emptyKey);
    return (
      <ol className="dm-events">
        {events.slice(0, effectiveLimit).map((event) => (
          <li key={event.id}>
            <time dateTime={event.at}>{formatTime(event.at)}</time>
            <span>{eventText(event)}</span>
          </li>
        ))}
      </ol>
    );
  };

  const events = data?.events ?? [];
  const fastReport = data?.modules.find((report) => report.id === "fast");
  const fast = fastOperations(readModuleIntegration(fastReport).summary);
  const agentReport = data?.modules.find((report) => report.id === "devagent");
  const agent = devAgentTaskState(readModuleIntegration(agentReport).summary);

  const projectFeed = moduleFeed({
    moduleId: "fast",
    report: fastReport,
    fieldReported: fast?.projectsReported === true,
    empty: fast?.recentProjects.length === 0,
    emptyKey: "activity.emptyProjects",
    children: (
      <ol className="dm-events">
        {(fast?.recentProjects ?? []).slice(0, limit).map((project) => (
          <li key={project.id}>
            <time dateTime={project.addedAt ?? undefined}>{project.addedAt ? formatTime(project.addedAt) : unknown}</time>
            <span>{project.name ?? project.id}</span>
          </li>
        ))}
      </ol>
    )
  });

  const sessionFeed = moduleFeed({
    moduleId: "fast",
    report: fastReport,
    fieldReported: fast?.sessionsReported === true,
    empty: fast?.recentSessions.length === 0,
    emptyKey: "activity.emptySessions",
    children: (
      <ol className="dm-events">
        {(fast?.recentSessions ?? []).slice(0, limit).map((session) => (
          <li key={`${session.backend ?? "unknown"}:${session.id}`}>
            <time dateTime={session.updatedAt ?? undefined}>{session.updatedAt ? formatTime(session.updatedAt) : unknown}</time>
            <span>{session.title ?? session.id}{session.backend ? <span className="dm-muted"> · {session.backend}</span> : null}</span>
          </li>
        ))}
      </ol>
    )
  });

  const agentFeed = moduleFeed({
    moduleId: "devagent",
    report: agentReport,
    fieldReported: agent?.runsReported === true,
    empty: false,
    emptyKey: "activity.empty",
    children: (
      <p className="dm-activity-counts">{t("activity.agentTaskCounts", { active: agent?.active ?? unknown, waiting: agent?.waitingForApproval ?? unknown })}</p>
    )
  });

  return (
    <section className="dm-section" aria-labelledby="activity-title">
      <div className="dm-section__head">
        <h2 id="activity-title">{t("activity.title")}</h2>
        {compact ? (
          <a className="dm-link" href={routeHref("activity")}>
            {t("activity.open")}
          </a>
        ) : null}
      </div>
      {compact ? (
        <div className="dm-card dm-activity dm-activity--compact">
          <Feed icon="activity" title={t("activity.system")}>{eventList(events.filter((e) => !e.code.startsWith("security.")), "activity.emptyEvents")}</Feed>
        </div>
      ) : (
        <div className="dm-card dm-activity">
          <Feed icon="folder" title={t("activity.projects")}>{projectFeed}</Feed>
          <Feed icon="sparkle" title={t("activity.aiSessions")}>{sessionFeed}</Feed>
          <Feed icon="agent" title={t("activity.agentTasks")}>{agentFeed}</Feed>
          <Feed icon="activity" title={t("activity.system")}>{eventList(events.filter((e) => !e.code.startsWith("security.")), "activity.emptyEvents")}</Feed>
          <Feed icon="shield" title={t("activity.security")}>{eventList(events.filter((e) => e.code.startsWith("security.")), "activity.emptySecurityEvents")}</Feed>
        </div>
      )}
    </section>
  );
}
