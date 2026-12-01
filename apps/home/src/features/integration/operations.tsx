import { useI18n } from "../../i18n/I18nProvider.tsx";
import type { MessageKey } from "../../i18n/messages.ts";
import { devAgentTaskState, fastOperations, securityOperations, wrapperAppsState, type OperationalSummaryWithExtensions } from "./model.ts";

function Metric({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="dm-metric">
      <span>{label}</span>
      <strong className="dm-num">{value}</strong>
    </div>
  );
}

function dash(value: number | null, unknown: string): string | number {
  return value ?? unknown;
}

export function FastOperationsView({ summary }: { summary: OperationalSummaryWithExtensions | null }) {
  const { t, formatTime } = useI18n();
  const operations = fastOperations(summary);
  if (!operations) return <p className="dm-muted">{t("integration.noDetails")}</p>;
  const unknown = t("integration.unknownShort");
  return (
    <div className="dm-operation">
      <h3>{t("fast.sessions")}</h3>
      <div className="dm-operation__metrics">
        <Metric label={t("fast.sessionsMetric")} value={`${dash(operations.sessionsActive, unknown)} / ${dash(operations.sessionsTotal, unknown)}`} />
        <Metric label={t("fast.runsMetric")} value={`${dash(operations.runsActive, unknown)} / ${dash(operations.runsTotal, unknown)}`} />
        <Metric label={t("fast.waitingApproval")} value={dash(operations.runsWaitingForApproval, unknown)} />
        <Metric label={t("fast.controlQueued")} value={dash(operations.controlQueued, unknown)} />
        <Metric label={t("fast.controlNeedsReview")} value={dash(operations.controlNeedsReview, unknown)} />
        <Metric label={t("fast.projectsMetric")} value={dash(operations.projectsTotal, unknown)} />
      </div>
      {operations.backends.length ? (
        <ul className="dm-entity-list" aria-label={t("fast.backends")}>
          {operations.backends.map((backend) => (
            <li key={backend.id}>
              <span>{backend.id}</span>
              <span className="dm-muted">
                {backend.state ?? unknown} · {dash(backend.active, unknown)} / {dash(backend.total, unknown)}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {operations.recentSessions.length ? (
        <div>
          <h4>{t("fast.recentSessions")}</h4>
          <ol className="dm-events">
            {operations.recentSessions.map((session) => (
              <li key={`${session.backend ?? "unknown"}:${session.id}`}>
                <time dateTime={session.updatedAt ?? undefined}>{session.updatedAt ? formatTime(session.updatedAt) : unknown}</time>
                <span>{session.title ?? session.id} <span className="dm-muted">{session.backend ?? ""}{session.active ? ` · ${t("integration.active")}` : ""}</span></span>
              </li>
            ))}
          </ol>
        </div>
      ) : null}
    </div>
  );
}

export function DevAgentOperationsView({ summary }: { summary: OperationalSummaryWithExtensions | null }) {
  const { t } = useI18n();
  const state = devAgentTaskState(summary);
  if (!state) return <p className="dm-muted">{t("integration.noDetails")}</p>;
  const unknown = t("integration.unknownShort");
  const engine = state.engineReachable === null ? unknown : state.engineReachable ? t("integration.online") : t("integration.offline");
  return (
    <div className="dm-operation">
      <h3>{t("devagent.tasks")}</h3>
      <div className="dm-operation__metrics">
        <Metric label={t("devagent.active")} value={dash(state.active, unknown)} />
        <Metric label={t("devagent.waitingApproval")} value={dash(state.waitingForApproval, unknown)} />
        <Metric label={t("devagent.engine")} value={engine} />
        <Metric label={t("devagent.security")} value={state.securityAvailable === null ? unknown : state.securityAvailable ? t("integration.available") : t("integration.unavailable")} />
      </div>
    </div>
  );
}

export function WrapperOperationsView({ summary, list = true }: { summary: OperationalSummaryWithExtensions | null; list?: boolean }) {
  const { t, formatTime } = useI18n();
  const state = wrapperAppsState(summary);
  if (!state) return <p className="dm-muted">{t("integration.noDetails")}</p>;
  const unknown = t("integration.unknownShort");
  return (
    <div className="dm-operation">
      <h3>{t("wrapper.title")}</h3>
      <div className="dm-operation__metrics">
        <Metric label={t("wrapper.total")} value={dash(state.total, unknown)} />
        <Metric label={t("wrapper.running")} value={dash(state.running, unknown)} />
        <Metric label={t("wrapper.awaiting")} value={dash(state.awaitingApproval, unknown)} />
        <Metric label={t("wrapper.failed")} value={dash(state.failedBuilds, unknown)} />
      </div>
      {state.readable === false ? <p className="dm-inline-warning">{t("wrapper.unreadable")}</p> : null}
      {list && state.apps.length ? (
        <ul className="dm-entity-list">
          {state.apps.map((app) => (
            <li key={app.id}>
              <span>{app.name ?? app.id}</span>
              <span className="dm-muted">
                {app.status ?? unknown}{app.running ? ` · ${t("integration.active")}` : ""}{app.updatedAt ? ` · ${formatTime(app.updatedAt)}` : ""}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {list && state.readable !== false && state.apps.length === 0 && state.total === 0 ? <p className="dm-muted">{t("wrapper.noApps")}</p> : null}
    </div>
  );
}

export function SecurityOperationsView({ summary }: { summary: OperationalSummaryWithExtensions | null }) {
  const { t } = useI18n();
  const state = securityOperations(summary);
  if (!state) return <p className="dm-muted">{t("integration.noDetails")}</p>;
  const unknown = t("integration.unknownShort");
  const sandbox = ["verified", "unverified", "failed", "unreadable"].includes(state.sandboxVerification ?? "") ? state.sandboxVerification! : "unknown";
  return (
    <div className="dm-operation">
      <h3>{t("securityOps.title")}</h3>
      <div className="dm-operation__metrics">
        <Metric label={t("securityOps.countermeasures")} value={dash(state.activeCountermeasures, unknown)} />
        <Metric label={t("securityOps.unresolvedIncidents")} value={dash(state.unresolvedIncidents, unknown)} />
        <Metric label={t("securityOps.recoveryMethods")} value={dash(state.activeRecoveryMethods, unknown)} />
        <Metric label={t("securityOps.auditEvents")} value={dash(state.auditEvents, unknown)} />
      </div>
      <p className="dm-muted">{t("securityOps.sandbox")}: {t(`securityOps.sandbox.${sandbox}` as MessageKey)}</p>
    </div>
  );
}

export function ModuleOperationsView({ moduleId, summary }: { moduleId: string; summary: OperationalSummaryWithExtensions | null }) {
  if (moduleId === "fast") return <FastOperationsView summary={summary} />;
  if (moduleId === "devagent") return <DevAgentOperationsView summary={summary} />;
  if (moduleId === "wrapper") return <WrapperOperationsView summary={summary} />;
  if (moduleId === "security-agent") return <SecurityOperationsView summary={summary} />;
  return null;
}
