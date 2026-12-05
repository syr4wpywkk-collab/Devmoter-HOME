import type { HomeOverview, RecoveryRun, SecurityAgentReport, SecurityPosture, SecurityRecoveryStatus } from "@devmoter/contracts";
import type { ModuleDefinition } from "@devmoter/module-registry";
import { Icon, StatusBadge, type IconName } from "@devmoter/ui";
import { useI18n } from "../../i18n/I18nProvider.tsx";
import type { MessageKey } from "../../i18n/messages.ts";
import { routeHref } from "../../hooks/route.ts";
import { SandboxPanel } from "./SandboxPanel.tsx";
import { recoverySteps } from "../auth/recovery-methods.ts";

const AREA_ICONS: Record<string, IconName> = {
  permissions: "users",
  recovery: "lifebuoy",
  secrets: "key",
  logins: "lock",
  detection: "eye",
  countermeasures: "radar"
};

export function SecurityCenter({ data, module, compact = false, user }: { data: HomeOverview | null; module: ModuleDefinition | undefined; compact?: boolean; user?: string }) {
  const { t, text, locale } = useI18n();
  const security = data?.security;
  const report = security?.agent === "connected" ? security.report : undefined;
  return (
    <section className="dm-section" aria-labelledby="security-title">
      <div className="dm-section__head">
        <h2 id="security-title">{t("securityCenter.title")}</h2>
        {compact ? (
          <a className="dm-link" href={routeHref("security")}>
            {t("securityCenter.open")}
          </a>
        ) : null}
      </div>
      {!compact && <p className="dm-muted">{locale === "ja" ? "Security AgentはAPI専用サービスです。この画面で接続状態を確認できます。" : "Security Agent is an API-only service. Check its connection status here."}</p>}
      <div className="dm-card dm-security">
        <div className="dm-security__status" role="status">
          <Icon name="alert" size={22} className="dm-security__icon" />
          <div>
            <div className="dm-security__row">
              <strong>{t("securityCenter.agent")}</strong>
              <StatusBadge tone={agentTone(security)} label={agentLabel(security, t)} />
            </div>
            <p>{assessmentText(security, t)}</p>
          </div>
        </div>
        {!compact && report ? <AgentReportView report={report} /> : null}
        {!compact ? <SandboxPanel /> : null}
        {!compact && module ? (
          <ul className="dm-security__areas" aria-label={t("securityCenter.capabilities")}>
            {module.capabilities.map((capability) => (
              <li key={capability.id}>
                <Icon name={AREA_ICONS[capability.id] ?? "shield"} size={16} />
                <span>{text(capability.label)}</span>
                <span className="dm-pill">{capabilityLabel(capability.id, capability.status, report, t)}</span>
              </li>
            ))}
          </ul>
        ) : null}
        {!compact && security ? (
          <div className="dm-security__checks">
            <h3>{t("securityCenter.selfChecks")}</h3>
            <p className="dm-muted">{t("securityCenter.selfChecksNote")}</p>
            <ul>
              {security.selfChecks.map((check) => (
                <li key={check.id}>
                  <Icon name={check.state === "pass" ? "check" : "alert"} size={16} />
                  <span>{t(`check.${check.id}` as MessageKey)}</span>
                  <StatusBadge tone={check.state === "pass" ? "success" : "warning"} label={check.state === "pass" ? t("securityCenter.pass") : t("securityCenter.fail")} />
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {!compact ? (
          <div className="dm-security__recovery">
            <a className="dm-button" href="/recovery.html">
              <Icon name="lifebuoy" size={16} />
              {t("securityCenter.recovery")}
            </a>
            <p className="dm-muted">{t("securityCenter.recoveryNote")}</p>
            <h3>{t("auth.recovery.title")}</h3>
            <p className="dm-muted">{t("auth.recovery.note")}</p>
            <ul className="dm-auth__list">
              {recoverySteps(security?.agent === "connected" ? (security.report?.recovery ?? null) : null, user ?? "").map((s) => (
                <li key={s.label}>
                  <span>
                    {t(s.label)}
                    <code className="dm-muted">{s.command}</code>
                  </span>
                  {s.due ? <StatusBadge tone="warning" label={t("auth.recovery.due")} /> : null}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
    </section>
  );
}

type T = ReturnType<typeof useI18n>["t"];

function agentTone(security: SecurityPosture | undefined): "success" | "warning" | "muted" {
  if (security?.agent !== "connected") return "muted";
  if (security.assessment === "ok") return "success";
  return "warning";
}

function agentLabel(security: SecurityPosture | undefined, t: T): string {
  if (security?.agent === "connected") return t("overview.connected");
  if (security?.agent === "unreachable") return t("securityCenter.unreachable");
  return t("securityCenter.notConnected");
}

function assessmentText(security: SecurityPosture | undefined, t: T): string {
  if (!security) return t("overview.unavailable");
  if (security.agent === "unreachable") return t("securityCenter.unreachableNote");
  if (security.agent !== "connected") return t("securityCenter.unknown");
  return t(`securityCenter.assessment.${security.assessment}` as MessageKey);
}

function capabilityLabel(id: string, status: "available" | "planned", report: SecurityAgentReport | undefined, t: T): string {
  const live = report?.mechanisms.find((m) => m.id === id);
  if (live) return t(`mechanism.${live.status}` as MessageKey);
  if (!report && status === "available") return t("securityCenter.notConnected");
  return status === "available" ? t("module.available") : t("module.planned");
}

function AgentReportView({ report }: { report: SecurityAgentReport }) {
  const { t, formatTime } = useI18n();
  return (
    <div className="dm-security__report">
      <div>
        <h3>{t("securityCenter.scans")}</h3>
        <p className="dm-muted">{report.scannedAt ? t("securityCenter.scannedAt", { time: formatTime(report.scannedAt) }) : t("securityCenter.neverScanned")}</p>
        <ul className="dm-security__list">
          {report.scans.map((scan) => (
            <li key={`${scan.source}:${scan.target}`}>
              <span>{scan.source}</span>
              <span className="dm-muted">{scan.findingCount}</span>
              <StatusBadge tone={scan.coverage === "scanned" ? "success" : "warning"} label={t(`coverage.${scan.coverage}` as MessageKey)} />
            </li>
          ))}
        </ul>
      </div>
      <div>
        <h3>{t("securityCenter.findings", { count: report.findingTotal })}</h3>
        <ul className="dm-security__list">
          {report.findings.map((f) => (
            <li key={`${f.ruleId}:${f.fingerprint}:${f.target}:${f.line ?? ""}`}>
              <StatusBadge tone={f.severity === "high" || f.severity === "critical" ? "danger" : "warning"} label={t(`severity.${f.severity}` as MessageKey)} />
              <span>
                <code>{f.ruleId}</code> {f.target}
                {f.line !== null ? `:${f.line}` : ""}
                <span className="dm-muted"> — {f.message}</span>
              </span>
            </li>
          ))}
        </ul>
        {report.findingTotal > report.findings.length ? <p className="dm-muted">{t("securityCenter.findingsMore", { count: report.findingTotal - report.findings.length })}</p> : null}
        {report.suppressedTotal > 0 ? <p className="dm-muted">{t("securityCenter.suppressed", { count: report.suppressedTotal })}</p> : null}
      </div>
      <ul className="dm-security__list">
        <li>
          <span>{t("securityCenter.audit")}</span>
          <StatusBadge tone={report.audit.state === "ok" ? "success" : report.audit.state === "broken" ? "danger" : "warning"} label={t(`audit.${report.audit.state}` as MessageKey)} />
        </li>
        <RecoveryRows recovery={report.recovery} />
      </ul>
    </div>
  );
}

function formatBytes(bytes: number | null): string | null {
  if (bytes === null || !Number.isFinite(bytes)) return null;
  if (bytes < 1024) return `${bytes} B`;
  for (const [unit, scale] of [["GiB", 1024 ** 3], ["MiB", 1024 ** 2], ["KiB", 1024]] as const) {
    if (bytes >= scale) return `${(bytes / scale).toFixed(1)} ${unit}`;
  }
  return `${bytes} B`;
}

function sourceSummary(sources: string[]): string {
  if (sources.length <= 3) return sources.join(", ");
  return `${sources.slice(0, 3).join(", ")} +${sources.length - 3}`;
}

function RecoveryRows({ recovery }: { recovery: SecurityRecoveryStatus }) {
  const { t, locale } = useI18n();
  const date = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short"
  });
  const rotate = recovery.keys.some((k) => k.rotationDue);
  const test = recovery.keys.some((k) => k.testDue);
  const run = (r: RecoveryRun | null, failed: MessageKey) =>
    r ? <StatusBadge tone={r.ok ? "success" : "danger"} label={r.ok ? date.format(new Date(r.at)) : t(failed)} /> : <StatusBadge tone="muted" label={t("securityCenter.never")} />;
  return (
    <>
      <li>
        <span>{t("securityCenter.recoveryKeys", { count: recovery.keysActive })}</span>
        {recovery.keysActive === 0 ? <StatusBadge tone="danger" label={t("securityCenter.keyMissing")} /> : null}
        {rotate ? <StatusBadge tone="warning" label={t("securityCenter.keyRotate")} /> : null}
        {test && !rotate ? <StatusBadge tone="warning" label={t("securityCenter.keyTest")} /> : null}
      </li>
      {recovery.keysActive === 0 ? (
        <li>
          <code>devmoter recovery key init</code>
        </li>
      ) : null}
      {recovery.keys
        .filter((k) => k.rotationDue || k.testDue)
        .map((k) => (
          <li key={k.id}>
            <span>{t(k.rotationDue ? "securityCenter.keyRotateHint" : "securityCenter.keyTestHint", { id: k.id })}</span>
            <code>{k.rotationDue ? "devmoter recovery key rotate" : "devmoter recovery key test"}</code>
          </li>
        ))}
      <li>
        <span>{t("securityCenter.backupEngine")}</span>
        <StatusBadge tone={recovery.backupEngine ? "success" : "muted"} label={recovery.backupEngine ? t("common.present") : t("common.absent")} />
      </li>
      {recovery.backupProtection ? (
        <>
          <li>
            <span>{t("securityCenter.backupTargets")}</span>
            <span className="dm-muted">
              {recovery.backupProtection.sources.length ? sourceSummary(recovery.backupProtection.sources) : t("securityCenter.backupNoSources")}
              {recovery.backupProtection.databases > 0 ? ` · ${t("securityCenter.backupDatabases", { count: recovery.backupProtection.databases })}` : ""}
            </span>
          </li>
          <li>
            <span>{t("securityCenter.backupCapacity")}</span>
            <span className="dm-muted">
              {formatBytes(recovery.backupProtection.bytes) ?? t("securityCenter.backupCapacityUnknown")}
              {recovery.backupProtection.files !== null ? ` · ${t("securityCenter.backupFiles", { count: recovery.backupProtection.files })}` : ""}
              {!recovery.backupProtection.complete ? ` · ${t("securityCenter.backupIncomplete")}` : ""}
              {recovery.backupProtection.measuredAt ? ` · ${t("securityCenter.backupMeasuredAt", { time: date.format(new Date(recovery.backupProtection.measuredAt)) })}` : ""}
            </span>
          </li>
          {recovery.backupProtection.repo ? (
            <li>
              <span>{t("securityCenter.backupRepo")}</span>
              <code>{recovery.backupProtection.repo}</code>
            </li>
          ) : null}
        </>
      ) : (
        <li>
          <span>{t("securityCenter.backupTargets")}</span>
          <StatusBadge tone="warning" label={t("securityCenter.backupNotConfigured")} />
        </li>
      )}
      <li>
        <span>{t("securityCenter.backupSchedule")}</span>
        <StatusBadge tone={recovery.schedule ? "success" : "warning"} label={recovery.schedule ? t(`securityCenter.schedule.${recovery.schedule}` as MessageKey) : t("securityCenter.scheduleOff")} />
      </li>
      <li>
        <span>{t("securityCenter.lastBackup")}</span>
        {recovery.backupOverdue && recovery.lastBackup?.ok !== false ? <StatusBadge tone="warning" label={t("securityCenter.backupOverdue")} /> : null}
        {run(recovery.lastBackup, "securityCenter.backupFailed")}
      </li>
      {!recovery.schedule ? (
        <li>
          <code>devmoter recovery backup schedule --repo PATH --every daily</code>
        </li>
      ) : null}
      <li>
        <span>{t("securityCenter.lastRestoreTest")}</span>
        {run(recovery.lastRestoreTest, "securityCenter.restoreTestFailed")}
      </li>
      {!recovery.lastRestoreTest ? (
        <li>
          <code>devmoter-recovery restore test --repo {recovery.backupProtection?.repo ?? "PATH"}</code>
        </li>
      ) : null}
      {recovery.incidentsUnresolved > 0 ? (
        <li>
          <span>
            {t("securityCenter.incidentsUnresolved", {
              count: recovery.incidentsUnresolved
            })}
          </span>
          <code>devmoter security incident list --unresolved</code>
        </li>
      ) : null}
      {recovery.incidentsUnresolved > 0 ? (
        <li>
          <code>devmoter security incident resolve --id ID --root-cause TEXT --impact TEXT --actions TEXT --prevention TEXT</code>
        </li>
      ) : null}
    </>
  );
}
