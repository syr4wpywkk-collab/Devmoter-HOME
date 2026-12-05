import { useCallback, useEffect, useMemo, useState } from "react";
import { catalogModules, createModuleRegistry } from "@devmoter/module-registry";
import { I18nProvider, useI18n } from "./i18n/I18nProvider.tsx";
import { usePreferences } from "./hooks/usePreferences.ts";
import { useOverview } from "./hooks/useOverview.ts";
import { needsLogin, useAuth } from "./hooks/useAuth.ts";
import { LoginScreen } from "./features/auth/LoginScreen.tsx";
import type { HomeAuthStatus } from "@devmoter/contracts";
import { useRoute } from "./hooks/useRoute.ts";
import { moduleWorkspaceHref, nativeFastLink, routeHref } from "./hooks/route.ts";
import { Header } from "./layouts/Header.tsx";
import { MobileTabBar, Sidebar } from "./layouts/Sidebar.tsx";
import { MOBILE_PRIMARY, NAV_ITEMS } from "./layouts/nav-items.ts";
import { HomePage } from "./pages/HomePage.tsx";
import { ModulePage } from "./pages/ModulePage.tsx";
import { ActivityPage, HelpPage, ProjectsPage, SecurityPage, SettingsPage } from "./pages/SimplePages.tsx";
import { CommandPalette } from "./features/command-palette/CommandPalette.tsx";
import type { Command } from "./features/command-palette/commands.ts";
import { QUICK_ACTIONS } from "./features/quick-actions/actions.ts";
import { deriveNotices } from "./features/notifications/notifications.ts";
import type { Preferences } from "./hooks/preferences.ts";

const registry = createModuleRegistry(catalogModules);

function isTyping(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  return !!el && (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName));
}

function Shell({ preferences, update, auth, onAuthChanged }: { preferences: Preferences; update: (patch: Partial<Preferences>) => void; auth: HomeAuthStatus | null; onAuthChanged: () => void }) {
  const { t, text, locale } = useI18n();
  const [route, navigate] = useRoute();
  const overview = useOverview(onAuthChanged);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [palette, setPalette] = useState<string | null>(null);
  const modules = useMemo(() => registry.list(), []);
  const toggleSidebar = useCallback(() => update({ sidebarCollapsed: !preferences.sidebarCollapsed }), [preferences.sidebarCollapsed, update]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const mod = event.ctrlKey || event.metaKey;
      if (mod && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setPalette((open) => (open === null ? "" : null));
      } else if (mod && event.key.toLowerCase() === "b") {
        event.preventDefault();
        toggleSidebar();
      } else if (event.key === "/" && !isTyping(event.target) && palette === null) {
        event.preventDefault();
        setPalette("");
      } else if (event.key === "Escape") {
        setDrawerOpen(false);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [palette, toggleSidebar]);

  useEffect(() => {
    document.getElementById("dm-main")?.focus({ preventScroll: true });
    window.scrollTo({ top: 0 });
  }, [route]);

  const commands = useMemo<Command[]>(() => {
    const isDark = preferences.theme === "dark" || (preferences.theme === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
    return [
      ...NAV_ITEMS.map((item) => ({ id: `nav-${item.section}`, group: "navigation" as const, label: t("palette.go", { name: t(item.label) }), icon: item.icon, run: () => navigate(item.section) })),
      ...modules.map((m) => ({ id: `module-${m.id}`, group: "modules" as const, label: m.name, keywords: `${m.id} ${text(m.description)}`, icon: m.icon, run: () => navigate(m.nav) })),
      ...QUICK_ACTIONS.map((a) => ({
        id: `action-${a.id}`,
        group: "actions" as const,
        label: t("actions.paletteGuide", { name: t(a.label), destination: t(a.destinationLabel) }),
        keywords: `${t(a.label)} ${t(a.detail)}`,
        icon: a.icon,
        hint: t(a.destinationLabel),
        run: () => navigate(a.target)
      })),
      { id: "recovery", group: "actions", label: t("palette.recovery"), icon: "lifebuoy", run: () => location.assign("/recovery.html") },
      { id: "theme", group: "preferences", label: t("palette.toggleTheme"), icon: "sun", run: () => update({ theme: isDark ? "light" : "dark" }) },
      { id: "locale", group: "preferences", label: t("palette.toggleLanguage"), icon: "info", run: () => update({ locale: preferences.locale === "ja" ? "en" : "ja" }) },
      { id: "sidebar", group: "preferences", label: t("palette.toggleSidebar"), icon: "sidebar", run: toggleSidebar }
    ];
  }, [modules, navigate, preferences.locale, preferences.theme, t, text, toggleSidebar, update]);

  const notices = deriveNotices(overview.connection, overview.data, modules);
  const routeModule = registry.byNav(route);

  let page: React.ReactNode;
  if (route === "security") page = <SecurityPage overview={overview} modules={modules} auth={auth} />;
  else if (route === "projects") page = <ProjectsPage overview={overview} modules={modules} connection={overview.connection} />;
  else if (routeModule) page = <ModulePage module={routeModule} report={overview.data?.modules.find((r) => r.id === routeModule.id)} modules={modules} reports={overview.data?.modules} connection={overview.connection} />;
  else if (route === "activity") page = <ActivityPage overview={overview} modules={modules} />;
  else if (route === "settings") {
    page = <SettingsPage preferences={preferences} update={update} auth={auth} onAuthChanged={onAuthChanged} />;
  }
  else if (route === "help") page = <HelpPage />;
  else page = <HomePage overview={overview} modules={modules} />;

  return (
    <div className={`dm-app${preferences.sidebarCollapsed ? " is-collapsed" : ""}`}>
      <a className="dm-skip" href="#dm-main" onClick={(e) => { e.preventDefault(); document.getElementById("dm-main")?.focus(); }}>{t("app.skip")}</a>
      <Header route={route} modules={modules} reports={overview.data?.modules} auth={auth} connection={overview.connection} security={overview.data?.security} notices={notices} onSelectRoute={navigate} onOpenPalette={(q) => setPalette(q ?? "")} onOpenDrawer={() => setDrawerOpen(true)} />
      <Sidebar route={route} collapsed={preferences.sidebarCollapsed} drawerOpen={drawerOpen} onToggleCollapsed={toggleSidebar} onCloseDrawer={() => setDrawerOpen(false)} />
      <main id="dm-main" className="dm-main" tabIndex={-1}>
        <nav className="dm-module-switcher" aria-label={locale === "ja" ? "モジュール切替" : "Switch modules"}>
          <span className="dm-module-switcher__label">{locale === "ja" ? "モジュール切替" : "Switch modules"}</span>
          <div className="dm-module-switcher__links">
            <a className="dm-button" href={routeHref("home")} aria-current={route === "home" ? "page" : undefined}>HOME</a>
            {modules.map((module) => {
              const report = overview.data?.modules.find(r => r.id === module.id);
              const native = module.id === "fast" ? nativeFastLink(report, location.hostname) : null;
              const href = native ?? (module.id === "fast" || (module.id === "wrapper" || module.id === "devagent") && report?.state !== "running" ? routeHref(module.nav) : moduleWorkspaceHref(module.id, module.nav));
              const internal = href === routeHref(module.nav);
              const suffix = module.id === "fast" ? (native ? (locale === "ja" ? "（完全版）" : " (full)") : (locale === "ja" ? "（管理）" : " (manage)")) :
                module.kind === "library" || module.id === "base" || module.id === "security-agent" ? (locale === "ja" ? "（管理）" : " (manage)") : "";
              return <a key={module.id} className="dm-button" href={href} {...(native ? { target: "_blank", rel: "noopener noreferrer" } : {})} aria-current={internal && route === module.nav ? "page" : undefined}>{module.name}{suffix}</a>;
            })}
          </div>
          <p className="dm-muted dm-module-switcher__hint">{locale === "ja"
            ? "Agent・WrapperはHOME経由で利用します。FAST完全版は別オリジンで開き、その他のホスト管理用接続は各管理画面で選択してください。"
            : "Agent and Wrapper use HOME. Full FAST opens on a separate origin; host-only management links are available from module management pages."}</p>
        </nav>
        {page}
      </main>
      <MobileTabBar route={route} items={MOBILE_PRIMARY} onMore={() => setDrawerOpen(true)} />
      {palette !== null ? <CommandPalette commands={commands} initialQuery={palette} onClose={() => setPalette(null)} /> : null}
    </div>
  );
}

export function App() {
  const { preferences, update } = usePreferences();
  const auth = useAuth();
  const status = auth.phase === "ready" ? auth.status : null;
  let body: React.ReactNode;
  if (auth.phase === "loading") body = null;
  else if (needsLogin(auth)) body = <LoginScreen status={status} onSignedIn={auth.reload} />;
  else body = <Shell preferences={preferences} update={update} auth={status} onAuthChanged={auth.reload} />;
  return <I18nProvider locale={preferences.locale}>{body}</I18nProvider>;
}
