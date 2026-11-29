import type { HomeOverview, SystemEvent } from "@devmoter/contracts";
import type { ModuleDefinition } from "@devmoter/module-registry";
import { Icon, type IconName } from "@devmoter/ui";
import { useI18n } from "../../i18n/I18nProvider.tsx";
import type { MessageKey } from "../../i18n/messages.ts";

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
  const notConnected = <p className="dm-muted">{t("activity.notConnected")}</p>;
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
  return (
    <section className="dm-section" aria-labelledby="activity-title">
      <div className="dm-section__head">
        <h2 id="activity-title">{t("activity.title")}</h2>
      </div>
      <div className="dm-card dm-activity">
        <Feed icon="folder" title={t("activity.projects")}>{notConnected}</Feed>
        <Feed icon="sparkle" title={t("activity.aiSessions")}>{notConnected}</Feed>
        <Feed icon="agent" title={t("activity.agentTasks")}>{notConnected}</Feed>
        <Feed icon="activity" title={t("activity.system")}>{list(events.filter((e) => !e.code.startsWith("security.")))}</Feed>
        <Feed icon="shield" title={t("activity.security")}>{list(events.filter((e) => e.code.startsWith("security.")))}</Feed>
      </div>
    </section>
  );
}
