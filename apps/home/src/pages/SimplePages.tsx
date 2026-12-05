import { useEffect, useState } from "react";
import type { ModuleDefinition } from "@devmoter/module-registry";
import { HOME_API_PREFIX, type HomeAuthStatus, type ModuleStatusReport, type SecurityRecoveryStatus } from "@devmoter/contracts";
import { Icon, StatusBadge } from "@devmoter/ui";
import { fastOperations, readModuleIntegration } from "../features/integration/model.ts";
import { WrapperOperationsView } from "../features/integration/operations.tsx";
import { reasonKey, STATE_TONE, stateLabelKey } from "../features/launcher/status.ts";
import type { Connection } from "../hooks/useOverview.ts";
import { localModuleLink } from "../hooks/route.ts";
import { useI18n } from "../i18n/I18nProvider.tsx";
import { RecentActivity } from "../features/activity/RecentActivity.tsx";
import { SecurityCenter } from "../features/security/SecurityCenter.tsx";
import type { OverviewState } from "../hooks/useOverview.ts";
import type { Preferences, ThemePreference } from "../hooks/preferences.ts";
import { AuthCenter } from "../features/auth/AuthCenter.tsx";
import { DetectionCenter } from "../features/detection/DetectionCenter.tsx";
import { VaultCenter } from "../features/vault/VaultCenter.tsx";
import { PermissionCenter } from "../features/permissions/PermissionCenter.tsx";

function SourceStatus({ module, report, connection }: { module: ModuleDefinition; report: ModuleStatusReport | undefined; connection: Connection }) {
  const { t } = useI18n();
  return (
    <span className="dm-muted">
      <StatusBadge tone={STATE_TONE[report?.state ?? "unknown"]} label={t(stateLabelKey(report, connection))} />{" "}
      {t(reasonKey(report, connection), { env: module.health?.urlEnv ?? "" })}
    </span>
  );
}

export function ProjectsPage({ overview, modules, connection }: { overview: OverviewState; modules: readonly ModuleDefinition[]; connection: Connection }) {
  const { t, formatTime } = useI18n();
  const [query, setQuery] = useState("");
  const fast = modules.find((module) => module.id === "fast");
  const wrapper = modules.find((module) => module.id === "wrapper");
  const fastReport = overview.data?.modules.find((report) => report.id === "fast");
  const wrapperReport = overview.data?.modules.find((report) => report.id === "wrapper");
  const fastIntegration = readModuleIntegration(fastReport);
  const wrapperIntegration = readModuleIntegration(wrapperReport);
  const operations = fastOperations(fastIntegration.summary);
  const fastLocal = localModuleLink(fastReport?.openUrl, location.hostname);
  const wrapperLocal = localModuleLink(wrapperReport?.openUrl, location.hostname);
  const normalizedQuery = query.trim().toLowerCase();
  const filteredProjects = operations?.recentProjects.filter((project) => {
    if (!normalizedQuery) return true;
    const label = (project.name ?? project.id).toLowerCase();
    return label.includes(normalizedQuery) || project.id.toLowerCase().includes(normalizedQuery);
  }) ?? [];
  return (
    <section className="dm-section" aria-labelledby="projects-title">
      <div className="dm-page-head">
        <span className="dm-module-card__icon"><Icon name="folder" size={26} /></span>
        <div className="dm-card-title-row">
          <h1 id="projects-title">{t("projects.title")}</h1>
          {fast ? <SourceStatus module={fast} report={fastReport} connection={connection} /> : null}
        </div>
      </div>
      <div className="dm-search-row">
        <input
          type="search"
          className="dm-input"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t("projects.searchPlaceholder")}
          aria-label={t("projects.searchPlaceholder")}
        />
      </div>
      <div className="dm-split">
        <div className="dm-card">
          <div className="dm-card-title-row">
            <h2>{t("projects.fast.title")}</h2>
          </div>
          {operations?.projectsReported ? (
            <>
              <div className="dm-operation__metrics">
                <div className="dm-metric"><span>{t("projects.fast.count")}</span><strong className="dm-num">{operations.projectsTotal ?? t("integration.unknownShort")}</strong></div>
              </div>
              {filteredProjects.length ? (
                <ul className="dm-entity-list">
                  {filteredProjects.map((project) => (
                    <li key={project.id}>
                      <span>{project.name ?? project.id}</span>
                      <span className="dm-muted">{project.addedAt ? formatTime(project.addedAt) : t("integration.unknownShort")}</span>
                    </li>
                  ))}
                </ul>
              ) : operations.projectsTotal === 0 ? (
                <p className="dm-muted">{t("projects.fast.empty")}</p>
              ) : normalizedQuery ? (
                <p className="dm-muted">{t("projects.searchEmpty")}</p>
              ) : null}
            </>
          ) : <p className="dm-muted">{t("projects.fast.unreported")}</p>}
          {fastReport?.state === "running" && fastLocal ? (
            <a className="dm-button dm-button--primary" href={fastLocal} target="_blank" rel="noopener noreferrer">
              {t("launcher.openLocal")} <Icon name="external" size={16} />
            </a>
          ) : null}
        </div>
        <div className="dm-card">
          <div className="dm-card-title-row">
            <h2>{t("projects.wrapper.title")}</h2>
            {wrapper ? <SourceStatus module={wrapper} report={wrapperReport} connection={connection} /> : null}
          </div>
          <WrapperOperationsView summary={wrapperIntegration.summary} />
          {wrapperReport?.state === "running" ? (
            <a className="dm-button dm-button--primary" href="/apps/wrapper/">{t("launcher.openWrapperWorkspace")}</a>
          ) : null}
          {wrapperReport?.state === "running" && wrapperLocal ? (
            <details>
              <summary className="dm-muted">{t("launcher.openLocal")}</summary>
              <a className="dm-button" href={wrapperLocal} target="_blank" rel="noopener noreferrer">{t("launcher.openLocal")}</a>
            </details>
          ) : null}
        </div>
      </div>
    </section>
  );
}

export function ActivityPage({ overview, modules }: { overview: OverviewState; modules: readonly ModuleDefinition[] }) {
  const { t } = useI18n();
  return (
    <>
      <h1 className="dm-page-title">{t("activityPage.title")}</h1>
      <RecentActivity data={overview.data} modules={modules} limit={100} connection={overview.connection} />
    </>
  );
}

export function SecurityPage({ overview, modules, auth }: { overview: OverviewState; modules: readonly ModuleDefinition[]; auth: HomeAuthStatus | null }) {
  return (
    <>
      <SecurityCenter data={overview.data} module={modules.find((m) => m.nav === "security")} user={auth?.session?.user} />
      {auth?.session ? <DetectionCenter /> : null}
    </>
  );
}

export function SettingsPage({ preferences, update, auth, onAuthChanged }: { preferences: Preferences; update: (patch: Partial<Preferences>) => void; auth: HomeAuthStatus | null; onAuthChanged: () => void }) {
  const { t } = useI18n();
  const themes: ThemePreference[] = ["system", "light", "dark"];
  return (
    <section className="dm-section">
      <h1>{t("settings.title")}</h1>
      <div className="dm-card dm-settings">
        <fieldset>
          <legend>{t("settings.theme")}</legend>
          <div className="dm-segmented">
            {themes.map((theme) => (
              <label key={theme}>
                <input type="radio" name="theme" value={theme} checked={preferences.theme === theme} onChange={() => update({ theme })} />
                <span>{t(`settings.theme.${theme}`)}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <fieldset>
          <legend>{t("settings.language")}</legend>
          <div className="dm-segmented">
            {(["ja", "en"] as const).map((locale) => (
              <label key={locale} lang={locale}>
                <input type="radio" name="locale" value={locale} checked={preferences.locale === locale} onChange={() => update({ locale })} />
                <span>{locale === "ja" ? "日本語" : "English"}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <p className="dm-muted">{t("settings.storageNote")}</p>
      </div>
      {auth ? <AuthCenter status={auth} onChanged={onAuthChanged} /> : null}
      {auth?.session ? <PermissionCenter /> : null}
      {auth?.session ? <VaultCenter /> : null}
      <LocalBackupCard />
    </section>
  );
}

interface BackupStatus {
  enabled: boolean;
  lastRunAt: string | null;
  lastStatus: "idle" | "success" | "error";
  lastBackupFile: string | null;
  lastBackupSizeBytes: number | null;
  lastError: string | null;
}

function LocalBackupCard() {
  const { t } = useI18n();
  const [status, setStatus] = useState<BackupStatus | null>(null);
  const [busy, setBusy] = useState<"toggle" | "run" | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const res = await fetch(`${HOME_API_PREFIX}/settings/backup`);
        if (!res.ok || !active) return;
        const data = (await res.json()) as BackupStatus;
        if (active) setStatus(data);
      } catch {
        // Ignore initial fetch errors when offline or unauthenticated.
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  async function toggleEnabled() {
    if (busy) return;
    const nextEnabled = !(status?.enabled ?? false);
    setBusy("toggle");
    setError(null);
    try {
      const res = await fetch(`${HOME_API_PREFIX}/settings/backup`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: nextEnabled })
      });
      if (!res.ok) {
        setError(t("settings.backup.actionFailed"));
        return;
      }
      setStatus((await res.json()) as BackupStatus);
    } catch {
      setError(t("settings.backup.actionFailed"));
    } finally {
      setBusy(null);
    }
  }

  async function runBackup() {
    if (busy || !status?.enabled) return;
    setBusy("run");
    setError(null);
    try {
      const res = await fetch(`${HOME_API_PREFIX}/settings/backup/run`, {
        method: "POST"
      });
      if (!res.ok) {
        setError(t("settings.backup.actionFailed"));
        return;
      }
      setStatus((await res.json()) as BackupStatus);
    } catch {
      setError(t("settings.backup.actionFailed"));
    } finally {
      setBusy(null);
    }
  }

  const enabled = status?.enabled ?? false;
  const lastResultText = (() => {
    if (!status || status.lastStatus === "idle") return t("settings.backup.lastResultValue");
    if (status.lastStatus === "success") {
      const details = [status.lastBackupFile, status.lastRunAt].filter(Boolean).join(" · ");
      return details ? `${t("settings.backup.lastResultSuccess")} (${details})` : t("settings.backup.lastResultSuccess");
    }
    return status.lastError
      ? `${t("settings.backup.lastResultError")} (${status.lastError})`
      : t("settings.backup.lastResultError");
  })();

  return (
    <div className="dm-card">
      <h2>{t("settings.backup.title")}</h2>
      <p className="dm-muted">{t("settings.backup.intro")}</p>
      <dl className="dm-facts">
        <dt>{t("settings.backup.status")}</dt>
        <dd>{enabled ? t("settings.backup.enabled") : t("settings.backup.disabled")}</dd>
        <dt>{t("settings.backup.target")}</dt><dd>{t("settings.backup.targetValue")}</dd>
        <dt>{t("settings.backup.destination")}</dt><dd>{t("settings.backup.destinationValue")}</dd>
        <dt>{t("settings.backup.encryption")}</dt><dd>{t("settings.backup.encryptionValue")}</dd>
        <dt>{t("settings.backup.schedule")}</dt><dd>{t("settings.backup.scheduleValue")}</dd>
        <dt>{t("settings.backup.lastResult")}</dt><dd>{lastResultText}</dd>
        <dt>{t("settings.backup.restoreTest")}</dt><dd>{t("settings.backup.restoreTestValue")}</dd>
      </dl>
      {error ? <p className="dm-muted" role="alert">{error}</p> : null}
      <div className="dm-actions">
        <button type="button" className="dm-btn" onClick={() => void toggleEnabled()} disabled={busy !== null}>
          {busy === "toggle" ? t("settings.backup.saving") : enabled ? t("settings.backup.disable") : t("settings.backup.enable")}
        </button>
        <button type="button" className="dm-btn dm-btn-primary" onClick={() => void runBackup()} disabled={!enabled || busy !== null}>
          {busy === "run" ? t("settings.backup.running") : t("settings.backup.runNow")}
        </button>
      </div>
    </div>
  );
}

export function HelpPage() {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const shortcuts = [
    { keys: ["Ctrl", "/", "⌘", "+", "K"], label: t("shortcut.palette"), search: `ctrl cmd k ${t("shortcut.palette")}` },
    { keys: ["/"], label: t("shortcut.search"), search: `/ ${t("shortcut.search")}` },
    { keys: ["Ctrl", "/", "⌘", "+", "B"], label: t("shortcut.sidebar"), search: `ctrl cmd b ${t("shortcut.sidebar")}` }
  ];
  const privacyMatches = !q || `${t("settings.privacy")} ${t("settings.privacyBody")}`.toLowerCase().includes(q);
  const matchingShortcuts = q ? shortcuts.filter((s) => s.search.toLowerCase().includes(q) || t("settings.shortcuts").toLowerCase().includes(q)) : shortcuts;
  const hasResults = privacyMatches || matchingShortcuts.length > 0;

  return (
    <section className="dm-section" aria-labelledby="help-title">
      <h1 id="help-title">{t("help.title")}</h1>
      <div className="dm-card">
        <input
          type="search"
          className="dm-input"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t("help.searchPlaceholder")}
          aria-label={t("help.searchPlaceholder")}
        />
      </div>
      {!hasResults ? <p className="dm-muted">{t("help.noResults")}</p> : null}
      {privacyMatches ? (
        <div className="dm-card">
          <h2>{t("settings.privacy")}</h2>
          <p>{t("settings.privacyBody")}</p>
        </div>
      ) : null}
      {matchingShortcuts.length > 0 ? (
        <div className="dm-card">
          <h2>{t("settings.shortcuts")}</h2>
          <dl className="dm-facts">
            {matchingShortcuts.map((s) => (
              <div key={s.label} className="dm-facts__row">
                <dt>{s.keys.map((k, idx) => (k === "/" || k === "+" ? ` ${k} ` : <kbd key={`${k}-${idx}`}>{k}</kbd>))}</dt>
                <dd>{s.label}</dd>
              </div>
            ))}
          </dl>
        </div>
      ) : null}

    </section>
  );
}
