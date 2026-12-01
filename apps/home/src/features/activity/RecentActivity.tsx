import type { HomeOverview, SystemEvent } from "@devmoter/contracts";
import type { ModuleDefinition } from "@devmoter/module-registry";
import { Icon, type IconName } from "@devmoter/ui";
import { useI18n } from "../../i18n/I18nProvider.tsx";
import type { MessageKey } from "../../i18n/messages.ts";
import { devAgentTaskState, fastOperations, readModuleIntegration } from "../integration/model.ts";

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

export function RecentActivity({ data, modules, limit = 6 }: { data: HomeOverview | null; modules: readonly ModuleDefinition[]; limit?: number }) {
  const { t, formatTime } = useI18n();
  const eventText = useEventText(modules);
  const notReported = <p className="dm-muted">{t("activity.notReported")}</p>;
  const list = (events: SystemEvent[]) =>
    !data ? (
      <p className="dm-muted">{t("activity.offline")}</p>
    ) : events.length === 0 ? (
      <p className="dm-muted">{t("activity.empty")}</p>
    ) : (
      <ol className="dm-events">
        {events.slice(0, limit).map((event) => (
          <li key={event.id}>
            <time dateTime={event.at}>{formatTime(event.at)}</time>
            <span>{eventText(event)}</span>
          </li>
        ))}
      </ol>
    );
  const events = data?.events ?? [];
  const fastSummary = readModuleIntegration(data?.modules.find((report) => report.id === "fast")).summary;
  const fast = fastOperations(fastSummary);
  const agent = devAgentTaskState(readModuleIntegration(data?.modules.find((report) => report.id === "devagent")).summary);
  const unknown = t("integration.unknownShort");
  const projectFeed = !data ? <p className="dm-muted">{t("activity.offline")}</p> : !fast?.projectsReported ? notReported : fast.recentProjects.length ? (
    <ol className="dm-events">
      {fast.recentProjects.slice(0, limit).map((project) => (
        <li key={project.id}>
          <time dateTime={project.addedAt ?? undefined}>{project.addedAt ? formatTime(project.addedAt) : unknown}</time>
          <span>{project.name ?? project.id}</span>
        </li>
      ))}
    </ol>
  ) : <p className="dm-muted">{t("activity.empty")}</p>;
  const sessionFeed = !data ? <p className="dm-muted">{t("activity.offline")}</p> : !fast?.sessionsReported ? notReported : fast.recentSessions.length ? (
    <ol className="dm-events">
      {fast.recentSessions.slice(0, limit).map((session) => (
        <li key={`${session.backend ?? "unknown"}:${session.id}`}>
          <time dateTime={session.updatedAt ?? undefined}>{session.updatedAt ? formatTime(session.updatedAt) : unknown}</time>
          <span>{session.title ?? session.id}{session.backend ? <span className="dm-muted"> · {session.backend}</span> : null}</span>
        </li>
      ))}
    </ol>
  ) : <p className="dm-muted">{t("activity.empty")}</p>;
  const agentFeed = !data ? <p className="dm-muted">{t("activity.offline")}</p> : agent ? (
    <p className="dm-muted">{t("activity.agentTaskCounts", { active: agent.active ?? unknown, waiting: agent.waitingForApproval ?? unknown })}</p>
  ) : notReported;
  return (
    <section className="dm-section" aria-labelledby="activity-title">
      <div className="dm-section__head">
        <h2 id="activity-title">{t("activity.title")}</h2>
      </div>
      <div className="dm-card dm-activity">
        <Feed icon="folder" title={t("activity.projects")}>{projectFeed}</Feed>
        <Feed icon="sparkle" title={t("activity.aiSessions")}>{sessionFeed}</Feed>
        <Feed icon="agent" title={t("activity.agentTasks")}>{agentFeed}</Feed>
        <Feed icon="activity" title={t("activity.system")}>{list(events.filter((e) => !e.code.startsWith("security.")))}</Feed>
        <Feed icon="shield" title={t("activity.security")}>{list(events.filter((e) => e.code.startsWith("security.")))}</Feed>
      </div>
    </section>
  );
}
