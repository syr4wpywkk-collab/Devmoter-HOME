import type { ModuleDefinition } from "@devmoter/module-registry";
import { Icon } from "@devmoter/ui";
import { useI18n } from "../i18n/I18nProvider.tsx";
import { RecentActivity } from "../features/activity/RecentActivity.tsx";
import { SecurityCenter } from "../features/security/SecurityCenter.tsx";
import type { OverviewState } from "../hooks/useOverview.ts";
import type { Preferences, ThemePreference } from "../hooks/preferences.ts";
import type { HomeAuthStatus, SecurityRecoveryStatus } from "@devmoter/contracts";
import { AuthCenter } from "../features/auth/AuthCenter.tsx";
import { DetectionCenter } from "../features/detection/DetectionCenter.tsx";
import { VaultCenter } from "../features/vault/VaultCenter.tsx";
import { PermissionCenter } from "../features/permissions/PermissionCenter.tsx";

export function ProjectsPage() {
  const { t } = useI18n();
  return (
    <section className="dm-section">
      <h1>{t("projects.title")}</h1>
      <div className="dm-card dm-empty">
        <Icon name="folder" size={28} />
        <p>{t("projects.body")}</p>
        <span className="dm-pill">{t("actions.planned")}</span>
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
      <SecurityCenter data={overview.data} module={modules.find((m) => m.nav === "security")} />
      {auth?.session ? <DetectionCenter /> : null}
    </>
  );
}

export function SettingsPage({ preferences, update, auth, recovery, onAuthChanged }: { preferences: Preferences; update: (patch: Partial<Preferences>) => void; auth: HomeAuthStatus | null; recovery: SecurityRecoveryStatus | null; onAuthChanged: () => void }) {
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
        <fieldset>
          <legend>{t("settings.sidebar")}</legend>
          <label className="dm-check">
            <input type="checkbox" checked={preferences.sidebarCollapsed} onChange={(e) => update({ sidebarCollapsed: e.target.checked })} />
            <span>{t("settings.sidebarCollapsed")}</span>
          </label>
        </fieldset>
        <p className="dm-muted">{t("settings.storageNote")}</p>
      </div>
      {auth ? <AuthCenter status={auth} recovery={recovery} onChanged={onAuthChanged} /> : null}
      {auth?.session ? <PermissionCenter /> : null}
      {auth?.session ? <VaultCenter /> : null}
      <div className="dm-card">
        <h2>{t("settings.privacy")}</h2>
        <p>{t("settings.privacyBody")}</p>
      </div>
      <div className="dm-card">
        <h2>{t("settings.shortcuts")}</h2>
        <dl className="dm-facts">
          <dt><kbd>Ctrl</kbd> / <kbd>⌘</kbd> + <kbd>K</kbd></dt><dd>{t("shortcut.palette")}</dd>
          <dt><kbd>/</kbd></dt><dd>{t("shortcut.search")}</dd>
          <dt><kbd>Ctrl</kbd> / <kbd>⌘</kbd> + <kbd>B</kbd></dt><dd>{t("shortcut.sidebar")}</dd>
        </dl>
      </div>
    </section>
  );
}
