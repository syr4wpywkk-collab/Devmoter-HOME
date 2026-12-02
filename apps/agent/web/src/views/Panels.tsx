import { useEffect, useState, type ReactNode } from 'react';
import { api, type AuditEntry, type Mode, type ModelInventory, type RunView, type NamedItem, type Status, type ToolsResponse } from '../lib/api';
import { useI18n, type TKey } from '../lib/i18n';
import { applyTheme, loadTheme, type ThemePref } from '../lib/theme';

function ScrollTable({ label, children }: { label: string; children: ReactNode }) {
  const { t } = useI18n();
  return <div className="table-container">
    <p className="table-scroll-hint">{t('table.scrollHint')}</p>
    <div className="table-wrap" role="region" aria-label={label} tabIndex={0}>{children}</div>
  </div>;
}

function useLoad<T>(load: () => Promise<T>): { data: T | null; error: string | null; reload: () => void } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let live = true;
    load().then((d) => live && setData(d)).catch((e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick]);
  return { data, error, reload: () => setTick((n) => n + 1) };
}

function Loaded<T>({ state, children }: { state: { data: T | null; error: string | null; reload: () => void }; children: (d: T) => ReactNode }) {
  const { t } = useI18n();
  if (state.error) return <div className="banner error" role="alert">{state.error} <button className="link" onClick={state.reload}>{t('common.retry')}</button></div>;
  if (!state.data) return <p className="muted pad">{t('common.loading')}</p>;
  return <>{children(state.data)}</>;
}

export function NotConnected({ route }: { route: string }) {
  const { t } = useI18n();
  return (
    <div className="panel">
      <div className="card empty-state">
        <span className="pill muted">{t('status.notConnected')}</span>
        <h2>{t(`nav.${route}` as TKey)}</h2>
        <p className="muted">{t('status.notConnectedBody')}</p>
      </div>
    </div>
  );
}

function ItemList({ items }: { items: NamedItem[] }) {
  return (
    <ul className="items">
      {items.map((i) => (
        <li key={i.name} className="card row-card">
          <strong>{i.name}</strong>
          {i.description && <span className="muted">{i.description}</span>}
        </li>
      ))}
    </ul>
  );
}


export function TasksView() {
  const { t } = useI18n();
  const [runs, setRuns] = useState<RunView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [stopping, setStopping] = useState<string | null>(null);

  useEffect(() => {
    const timer = setInterval(() => setTick((n) => n + 1), 3000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    let live = true;
    api.runs().then((d) => {
      if (!live) return;
      setRuns(d);
      setError(null);
    }).catch((e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [tick]);

  const stop = async (runId: string) => {
    setStopping(runId);
    try {
      await api.stop(runId);
      setTick((n) => n + 1);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setStopping(null);
    }
  };

  if (error) return <div className="panel"><div className="banner error" role="alert">{error} <button className="link" onClick={() => setTick((n) => n + 1)}>{t('common.retry')}</button></div></div>;
  if (!runs) return <div className="panel"><p className="muted pad">{t('common.loading')}</p></div>;
  const sorted = [...runs].sort((a, b) => b.startedAt - a.startedAt);
  return (
    <div className="panel">
      {sorted.length === 0 ? <p className="muted pad">{t('tasks.empty')}</p> : (
        <ScrollTable label={t('nav.tasks')}>
          <table>
            <thead><tr><th>{t('tasks.run')}</th><th>{t('tasks.mode')}</th><th>{t('tasks.status')}</th><th>{t('tasks.started')}</th><th>{t('tasks.tokens')}</th><th>{t('tasks.pending')}</th><th></th></tr></thead>
            <tbody>
              {sorted.map((run) => {
                const active = ['running', 'waiting_for_approval', 'stopping'].includes(run.status);
                const statusKey = run.status === 'waiting_for_approval' ? 'run.waiting' : run.status === 'completed' ? 'run.completed' : run.status === 'cancelled' ? 'run.cancelled' : run.status === 'failed' ? 'run.failed' : run.status === 'stopping' ? 'run.stopping' : 'run.running';
                return (
                  <tr key={run.runId}>
                    <td><code>{run.runId.slice(0, 12)}</code></td>
                    <td>{t(`mode.${run.mode}` as TKey)}</td>
                    <td><span className={`pill ${run.status === 'failed' ? 'danger' : active ? 'warn' : 'ok'}`}>{t(statusKey as TKey)}</span></td>
                    <td>{new Date(run.startedAt).toLocaleString()}</td>
                    <td className="num">{(run.inputTokens + run.outputTokens).toLocaleString()}</td>
                    <td className="num">{run.pendingApprovals + run.pendingClarifications}</td>
                    <td>{active && run.status !== 'stopping' && <button className="btn danger" disabled={stopping === run.runId} onClick={() => void stop(run.runId)}>{t('chat.stop')}</button>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </ScrollTable>
      )}
    </div>
  );
}

export function SkillsView() {
  const state = useLoad(api.skills);
  const { t } = useI18n();
  return <div className="panel"><p className="muted"><span className="pill muted">{t('status.readOnly')}</span></p><Loaded state={state}>{(d) => <ItemList items={d} />}</Loaded></div>;
}

export function AutomationsView({ status }: { status: Status | null }) {
  const { t } = useI18n();
  const state = useLoad(api.jobs);
  if (!status?.engine.capabilities.jobs) return <NotConnected route="automations" />;
  return <div className="panel"><p className="muted"><span className="pill muted">{t('status.readOnly')}</span></p><Loaded state={state}>{(d) => <ItemList items={d} />}</Loaded></div>;
}

export function ToolsView() {
  const { t } = useI18n();
  const state = useLoad<ToolsResponse>(api.tools);
  return (
    <div className="panel">
      <Loaded state={state}>
        {(d) => (
          <>
            {d.toolsets.map((ts) => (
              <section key={ts.name} className="card">
                <h2>{ts.name}</h2>
                {ts.description && <p className="muted">{ts.description}</p>}
                <ul className="tool-list">
                  {ts.tools.map((tool) => (
                    <li key={tool.name}>
                      <code>{tool.name}</code>
                      <span className={`pill risk-${tool.risk}`}>{t('tools.risk')}: {tool.risk}</span>
                      {tool.privileged && <span className="pill warn">{t('tools.privileged')}</span>}
                      {!tool.known && <span className="pill muted">{t('tools.unknown')}</span>}
                    </li>
                  ))}
                </ul>
              </section>
            ))}
            <section className="card">
              <h2>{t('tools.products')}</h2>
              <ul className="tool-list">
                {d.productAdapters.map((a) => <li key={a.id}><code>{a.id}</code><span className="pill muted">{t('status.notConnected')}</span></li>)}
              </ul>
            </section>
          </>
        )}
      </Loaded>
    </div>
  );
}

export function ModelsView() {
  const { t } = useI18n();
  const state = useLoad<ModelInventory>(api.models);
  return (
    <div className="panel">
      <Loaded state={state}>
        {(d) => d.models.length === 0 ? <p className="muted">{t('models.none')}</p> : (
          <ul className="items">
            {d.models.map((m) => (
              <li key={`${m.provider}::${m.model}`} className="card row-card">
                <strong>{m.model}</strong>
                <span className="muted">{m.providerLabel}</span>
                <span className={`pill ${m.external ? 'warn' : 'ok'}`}>{m.external ? t('models.external') : t('models.local')}</span>
                {m.reasoning && <span className="pill">{t('models.reasoning')}</span>}
                {d.current.model === m.model && d.current.provider === m.provider && <span className="pill ok">{t('models.current')}</span>}
              </li>
            ))}
          </ul>
        )}
      </Loaded>
    </div>
  );
}

function AuditTable({ rows }: { rows: AuditEntry[] }) {
  const { t } = useI18n();
  if (rows.length === 0) return <p className="muted">{t('activity.empty')}</p>;
  return (
    <ScrollTable label={t('nav.activity')}>
      <table>
        <thead><tr><th>Time</th><th>Event</th><th>Tool</th><th>Mode</th><th>Decision</th><th>Reason</th></tr></thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              <td>{new Date(r.at).toLocaleTimeString()}</td><td>{r.kind}</td><td>{r.tool ?? ''}</td><td>{r.mode ?? ''}</td>
              <td>{r.decision && <span className={`pill ${r.decision === 'deny' ? 'danger' : 'ok'}`}>{r.decision}</span>}</td><td>{r.reason ?? ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </ScrollTable>
  );
}

export function ActivityView() {
  const state = useLoad(api.activity);
  return <div className="panel"><Loaded state={state}>{(d) => <AuditTable rows={d} />}</Loaded></div>;
}

export function SecurityView({ status }: { status: Status | null }) {
  const { t } = useI18n();
  const modes = useLoad<Mode[]>(api.modes);
  const activity = useLoad(api.activity);
  const sec = status?.security;
  return (
    <div className="panel">
      <section className="card">
        <h2>{t('security.agent')}</h2>
        <p className={sec?.available ? 'ok-text' : 'warn-text'} role="status">{sec?.available ? t('security.available') : t('security.unavailable')}</p>
      </section>
      <section className="card">
        <h2>{t('security.modes')}</h2>
        <Loaded state={modes}>
          {(d) => (
            <ScrollTable label={t('security.modes')}>
              <table>
                <thead><tr><th>Mode</th><th>Max risk</th><th>Network</th><th>Write</th><th>Approvals</th><th>Budget</th></tr></thead>
                <tbody>
                  {d.map((m) => (
                    <tr key={m.id}>
                      <td>{t(`mode.${m.id}` as TKey)} {!m.available && <span className="pill muted">{t('status.notConnected')}</span>}</td>
                      <td>{m.maxRisk}</td><td>{m.allowNetwork ? t('common.yes') : t('common.no')}</td><td>{m.allowWrite ? t('common.yes') : t('common.no')}</td>
                      <td>{m.approvalChoices.join(', ')}</td><td>{Math.round(m.maxDurationSec / 60)}min · {(m.maxTotalTokens / 1000).toLocaleString()}k tok</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </ScrollTable>
          )}
        </Loaded>
      </section>
      <section className="card">
        <h2>{t('security.denials')}</h2>
        <Loaded state={activity}>{(d) => <AuditTable rows={d.filter((r) => r.decision === 'deny')} />}</Loaded>
      </section>
    </div>
  );
}

export function SettingsView({ status, onChange, onSignOut }: { status: Status | null; onChange: () => void; onSignOut: () => void }) {
  const { t, lang, setLang } = useI18n();
  const [theme, setTheme] = useState<ThemePref>(loadTheme);
  const settings = status?.settings;
  const save = async (patch: Parameters<typeof api.saveSettings>[0]) => {
    await api.saveSettings(patch);
    onChange();
  };
  return (
    <div className="panel">
      <section className="card form">
        <label>{t('settings.theme')}
          <select value={theme} onChange={(e) => { const v = e.target.value as ThemePref; setTheme(v); applyTheme(v); }}>
            <option value="system">{t('settings.system')}</option><option value="light">{t('settings.light')}</option><option value="dark">{t('settings.dark')}</option>
          </select>
        </label>
        <label>{t('settings.language')}
          <select value={lang} onChange={(e) => setLang(e.target.value as 'ja' | 'en')}>
            <option value="ja">日本語</option><option value="en">English</option>
          </select>
        </label>
        {settings && (
          <label>{t('settings.defaultMode')}
            <select value={settings.defaultMode} onChange={(e) => void save({ defaultMode: e.target.value as typeof settings.defaultMode })}>
              {['chat', 'ask', 'plan', 'research', 'review', 'agent', 'work'].map((m) => <option key={m} value={m}>{t(`mode.${m}` as TKey)}</option>)}
            </select>
          </label>
        )}
      </section>
      <section className="card form">
        <h2>{t('settings.privacy')}</h2>
        {settings && (
          <label className="check">
            <input type="checkbox" checked={settings.allowExternalAi} onChange={(e) => void save({ allowExternalAi: e.target.checked })} />
            <span>{t('settings.externalAi')}<small className="muted">{t('settings.externalAiHelp')}</small></span>
          </label>
        )}
        <p className="muted">{t('settings.telemetry')}</p>
      </section>
      <section className="card">
        <h2>{t('settings.shortcuts')}</h2>
        <dl className="shortcuts">
          <dt><kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>O</kbd></dt><dd>{t('shortcut.newChat')}</dd>
          <dt><kbd>Ctrl</kbd>+<kbd>K</kbd></dt><dd>{t('shortcut.search')}</dd>
          <dt><kbd>Enter</kbd></dt><dd>{t('shortcut.send')}</dd>
          <dt><kbd>Esc</kbd></dt><dd>{t('shortcut.stop')}</dd>
          <dt><kbd>Ctrl</kbd>+<kbd>\</kbd></dt><dd>{t('shortcut.sidebar')}</dd>
        </dl>
      </section>
      <button className="btn ghost" onClick={() => void api.logout().then(onSignOut)}>{t('settings.signOut')}</button>
    </div>
  );
}
