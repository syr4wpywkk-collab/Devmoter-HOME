import { useCallback, useEffect, useMemo, useState, type ReactElement } from "react";
import { api, isHomeMounted, UNAUTHORIZED_EVENT, type Status } from './lib/api';
import { engineDisplayState, engineLabelKey, homeLinkUrl } from './lib/connection-state';
import { DICTS, I18nContext, detectLang, type Lang, type TKey } from './lib/i18n';
import { ChatView } from './views/ChatView';
import { Login } from './views/Login';
import { ActivityView, AgentsView, MemoryView, McpView, ModelsView, ProjectsView, SecurityView, SettingsView, SkillsView, TasksView, ToolsView, AutomationsView } from './views/Panels';

export type Route = 'chat' | 'agents' | 'tasks' | 'automations' | 'memory' | 'skills' | 'tools' | 'mcp' | 'projects' | 'models' | 'activity' | 'security' | 'settings';

/** Sidebar destinations; `connected: false` renders an explicit not-connected screen. */
const NAV: { id: Route; icon: string; connected: boolean }[] = [
  { id: 'chat', icon: 'M4 5h16v11H8l-4 4z', connected: true },
  { id: 'agents', icon: 'M12 3a4 4 0 1 1 0 8 4 4 0 0 1 0-8zm-7 18a7 7 0 0 1 14 0', connected: true },
  { id: 'tasks', icon: 'M5 6h14M5 12h14M5 18h9', connected: true },
  { id: 'automations', icon: 'M12 3v4m0 10v4m9-9h-4M7 12H3m14.5-6.5-2.8 2.8M9.3 14.7l-2.8 2.8m0-11 2.8 2.8m5.4 5.4 2.8 2.8', connected: true },
  { id: 'memory', icon: 'M6 4h12v16H6zM9 8h6M9 12h6', connected: true },
  { id: 'skills', icon: 'M12 3l2.6 5.5 6 .8-4.4 4.1 1.1 6L12 16.6 6.7 19.4l1.1-6L3.4 9.3l6-.8z', connected: true },
  { id: 'tools', icon: 'M14 6a4 4 0 0 0-5 5l-6 6 3 3 6-6a4 4 0 0 0 5-5l-2 2-3-3z', connected: true },
  { id: 'mcp', icon: 'M8 7h8v4H8zM12 11v6M7 17h10', connected: true },
  { id: 'projects', icon: 'M3 7h7l2 2h9v10H3z', connected: true },
  { id: 'models', icon: 'M12 3l8 4.5v9L12 21l-8-4.5v-9zM12 12l8-4.5M12 12v9M12 12 4 7.5', connected: true },
  { id: 'activity', icon: 'M3 12h4l3-7 4 14 3-7h4', connected: true },
  { id: 'security', icon: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z', connected: true },
  { id: 'settings', icon: 'M12 9a3 3 0 1 1 0 6 3 3 0 0 1 0-6zM4 12h2m12 0h2M12 4v2m0 12v2', connected: true },
];

function readRoute(): Route {
  const id = location.hash.replace(/^#\/?/, '').split('/')[0];
  return (NAV.find((n) => n.id === id)?.id ?? 'chat') as Route;
}

export function Icon({ d, size = 18 }: { d: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

export function App() {
  const [lang, setLangState] = useState<Lang>(detectLang);
  const t = useCallback((k: TKey) => DICTS[lang][k], [lang]);
  const setLang = (l: Lang) => {
    localStorage.setItem('devmoter.lang', l);
    document.documentElement.lang = l;
    setLangState(l);
  };
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [route, setRoute] = useState<Route>(readRoute);
  const [status, setStatus] = useState<Status | null>(null);
  const [navOpen, setNavOpen] = useState(false);

  useEffect(() => {
    document.documentElement.lang = lang;
  }, [lang]);
  useEffect(() => {
    api.authStatus().then((r) => setAuthed(r.authenticated)).catch(() => setAuthed(false));
    const onHash = () => {
      setRoute(readRoute());
      setNavOpen(false);
    };
    const onUnauthorized = () => setAuthed(false);
    window.addEventListener('hashchange', onHash);
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    return () => {
      window.removeEventListener('hashchange', onHash);
      window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    };
  }, []);
  const refreshStatus = useCallback(() => {
    api.status().then(setStatus).catch(() => setStatus(null));
  }, []);
  useEffect(() => {
    if (!authed) return;
    refreshStatus();
    const id = setInterval(refreshStatus, 15_000);
    return () => clearInterval(id);
  }, [authed, refreshStatus]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === '\\') {
        e.preventDefault();
        setNavOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const i18n = useMemo(() => ({ lang, t, setLang }), [lang, t]);
  const engineState = engineDisplayState(status);
  const homeUrl = homeLinkUrl(isHomeMounted(), status?.homeUrl);
  const navItem = NAV.find((n) => n.id === route)!;

  if (authed === null) return <div className="splash">{t('common.loading')}</div>;
  if (!authed) return <I18nContext.Provider value={i18n}><Login onDone={() => setAuthed(true)} /></I18nContext.Provider>;

  const views: Record<Route, () => ReactElement> = {
    chat: () => <ChatView status={status} />,
    automations: () => <AutomationsView status={status} />,
    skills: () => <SkillsView />,
    tools: () => <ToolsView />,
    models: () => <ModelsView />,
    activity: () => <ActivityView />,
    security: () => <SecurityView status={status} />,
    settings: () => <SettingsView status={status} onChange={refreshStatus} onSignOut={() => setAuthed(false)} />,
    agents: () => <AgentsView />,
    tasks: () => <TasksView />,
    memory: () => <MemoryView />,
    mcp: () => <McpView />,
    projects: () => <ProjectsView />,
  };

  return (
    <I18nContext.Provider value={i18n}>
      <div className={`shell ${navOpen ? 'nav-open' : ''}`}>
        <a className="skip-link" href="#main">Skip to content</a>
        <aside className="sidebar" aria-label="DevMoter Agent">
          <div className="brand">
            <img src="./icon.svg" alt="" width={28} height={28} />
            <span>{t('app.title')}</span>
          </div>
          <nav>
            <ul>
              {NAV.map((n) => (
                <li key={n.id}>
                  <a href={`#/${n.id}`} className={n.id === route ? 'active' : ''} aria-current={n.id === route ? 'page' : undefined}>
                    <Icon d={n.icon} />
                    <span>{t(`nav.${n.id}` as TKey)}</span>
                    {!n.connected && <span className="pill muted">{t('status.notConnected')}</span>}
                  </a>
                </li>
              ))}
            </ul>
          </nav>
          <div className="sidebar-foot">
            {homeUrl
              ? <a className="home-link" href={homeUrl} rel="noopener">← {t('app.home')}</a>
              : <span className="muted">{t('app.homeUnset')}</span>}
            <div className={`engine-dot ${engineState}`} role="status">
              <span className="dot" aria-hidden="true" />
              {t(engineLabelKey(status) as TKey)}
              {engineState === 'demo' && <span className="pill warn">{t('app.mockEngine')}</span>}
            </div>
          </div>
        </aside>
        <div className="scrim" onClick={() => setNavOpen(false)} aria-hidden="true" />
        <div className="main-col">
          <header className="topbar">
            <button className="icon-btn nav-toggle" aria-label={t('shortcut.sidebar')} aria-expanded={navOpen} onClick={() => setNavOpen((v) => !v)}>
              <Icon d="M4 6h16M4 12h16M4 18h16" />
            </button>
            <h1>{t(`nav.${route}` as TKey)}</h1>
            {!navItem.connected && <span className="pill muted">{t('status.notConnected')}</span>}
          </header>
          <main id="main" tabIndex={-1}>{views[route]()}</main>
        </div>
      </div>
    </I18nContext.Provider>
  );
}
