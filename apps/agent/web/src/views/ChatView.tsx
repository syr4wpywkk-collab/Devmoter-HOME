import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Icon } from '../App';
import { Markdown } from '../components/Markdown';
import { api, ApiError, subscribeRun, type AgentEvent, type ChatMessage, type Mode, type ModeId, type ModelInventory, type SessionSummary, type Status } from '../lib/api';
import { useI18n, type TKey } from '../lib/i18n';
import { createTranscriptFollower } from './chat-scroll';

interface ToolItem { kind: 'tool'; id: string; tool: string; preview?: string; state: 'running' | 'ok' | 'failed'; durationMs?: number; progress?: string }
interface SubagentItem { kind: 'subagent'; id: string; goal: string; state: 'running' | 'ok' | 'failed'; summary?: string }
interface ApprovalItem { kind: 'approval'; requestId: string; tool: string; description: string; command?: string; choices: string[]; resolved?: { choice: string; by: 'user' | 'policy' } }
interface ClarificationItem { kind: 'clarification'; requestId: string; question: string; choices: string[]; multiSelect?: boolean; resolved?: { answer?: string; by: 'user' | 'engine' } }
interface NoteItem { kind: 'note'; tone: 'warn' | 'error' | 'info'; text: string }
interface SteerItem { kind: 'steer'; accepted: boolean }
interface ReasoningItem { kind: 'reasoning'; text: string }
type LiveItem = ToolItem | SubagentItem | ApprovalItem | ClarificationItem | NoteItem | SteerItem | ReasoningItem;

interface LiveRun { runId: string; status: 'running' | 'waiting' | 'stopping' | 'completed' | 'failed' | 'cancelled'; text: string; items: LiveItem[]; inputTokens: number; outputTokens: number }

const ACTIVE = new Set(['running', 'waiting', 'stopping']);

/** Folds one engine event into the live run view (table-driven). */
const REDUCERS: { [K in AgentEvent['type']]?: (r: LiveRun, e: Extract<AgentEvent, { type: K }>) => LiveRun } = {
  'message.delta': (r, e) => ({ ...r, text: r.text + e.delta }),
  'message.interim': (r, e) => ({ ...r, text: e.text }),
  'reasoning.summary': (r, e) => ({ ...r, items: [...r.items, { kind: 'reasoning', text: e.text }] }),
  'tool.started': (r, e) => ({ ...r, items: [...r.items, { kind: 'tool', id: e.toolCallId, tool: e.tool, preview: e.preview, state: 'running' }] }),
  'tool.progress': (r, e) => ({ ...r, items: r.items.map((i) => (i.kind === 'tool' && i.id === e.toolCallId ? { ...i, progress: e.text } : i)) }),
  'tool.completed': (r, e) => ({ ...r, items: r.items.map((i) => (i.kind === 'tool' && i.id === e.toolCallId ? { ...i, state: e.ok ? 'ok' : 'failed', durationMs: e.durationMs } : i)) }),
  'subagent.start': (r, e) => ({ ...r, items: [...r.items, { kind: 'subagent', id: e.id, goal: e.goal, state: 'running' }] }),
  'subagent.complete': (r, e) => ({ ...r, items: r.items.map((i) => (i.kind === 'subagent' && i.id === e.id ? { ...i, state: e.ok ? 'ok' : 'failed', summary: e.summary } : i)) }),
  'approval.request': (r, e) => ({ ...r, status: 'waiting', items: [...r.items, { kind: 'approval', requestId: e.requestId, tool: e.tool, description: e.description, command: e.command, choices: e.choices }] }),
  'approval.resolved': (r, e) => {
    const items = r.items.map((i) => (i.kind === 'approval' && i.requestId === e.requestId ? { ...i, resolved: { choice: e.choice === 'settled' && i.resolved?.choice ? i.resolved.choice : e.choice, by: e.by } } : i));
    const waiting = items.some((i) => (i.kind === 'approval' || i.kind === 'clarification') && !i.resolved);
    return { ...r, status: waiting ? 'waiting' : r.status === 'waiting' ? 'running' : r.status, items };
  },
  'clarification.request': (r, e) => ({ ...r, status: 'waiting', items: [...r.items, { kind: 'clarification', requestId: e.requestId, question: e.question, choices: e.choices, multiSelect: e.multiSelect }] }),
  'clarification.resolved': (r, e) => {
    const items = r.items.map((i) => (i.kind === 'clarification' && i.requestId === e.requestId ? { ...i, resolved: { answer: e.answer ?? i.resolved?.answer, by: e.by } } : i));
    const waiting = items.some((i) => (i.kind === 'approval' || i.kind === 'clarification') && !i.resolved);
    return { ...r, status: waiting ? 'waiting' : r.status === 'waiting' ? 'running' : r.status, items };
  },
  'run.steered': (r, e) => ({ ...r, items: [...r.items, { kind: 'steer', accepted: e.accepted }] }),
  'replay.truncated': (r, e) => ({ ...r, items: [...r.items, { kind: 'note', tone: 'warn', text: `stream replay truncated from event ${e.oldestRetainedSeq}` }] }),
  usage: (r, e) => ({ ...r, inputTokens: e.inputTokens, outputTokens: e.outputTokens }),
  'policy.violation': (r, e) => ({ ...r, items: [...r.items, { kind: 'note', tone: 'warn', text: `${e.code}: ${e.message}` }] }),
  'run.completed': (r, e) => ({ ...r, status: 'completed', text: r.text || e.output || '' }),
  'run.failed': (r, e) => ({ ...r, status: 'failed', items: [...r.items, { kind: 'note', tone: 'error', text: e.error }] }),
  'run.cancelled': (r) => ({ ...r, status: 'cancelled' }),
};

function settle(run: LiveRun): LiveRun {
  if (ACTIVE.has(run.status)) return run;
  return { ...run, items: run.items.map((i) => ((i.kind === 'tool' || i.kind === 'subagent') && i.state === 'running' ? { ...i, state: 'failed' } : i)) };
}

function reduce(run: LiveRun, e: AgentEvent): LiveRun {
  const fn = REDUCERS[e.type] as ((r: LiveRun, ev: AgentEvent) => LiveRun) | undefined;
  return fn ? settle(fn(run, e)) : run;
}

function fmtCost(inv: ModelInventory | null, model: string, provider: string, input: number, output: number): string | null {
  const m = inv?.models.find((x) => x.model === model && x.provider === provider);
  if (!m || m.inputPrice === null || m.outputPrice === null) return null;
  return `$${((input * m.inputPrice + output * m.outputPrice) / 1_000_000).toFixed(4)}`;
}

/** Survives the re-login screen after a control-plane restart; never sent anywhere. */
const DRAFT_KEY = 'devmoter.draft';

export function ChatView({ status }: { status: Status | null }) {
  const { t } = useI18n();
  const caps = status?.engine.capabilities;
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [query, setQuery] = useState('');
  const [activeId, setActiveId] = useState<string | null>(() => location.hash.split('/')[2] ?? null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [modes, setModes] = useState<Mode[]>([]);
  const [mode, setMode] = useState<ModeId>(status?.settings.defaultMode ?? 'chat');
  const modeTouched = useRef(!!status);
  const openGeneration = useRef(0);
  const runGeneration = useRef(0);
  const listGeneration = useRef(0);
  const [opening, setOpening] = useState(false);
  const defaultMode = status?.settings.defaultMode;
  useEffect(() => {
    // Status arrives after mount; apply the saved default once unless the user already picked a mode.
    if (defaultMode && !modeTouched.current) setMode(defaultMode);
    if (defaultMode) modeTouched.current = true;
  }, [defaultMode]);
  const [inventory, setInventory] = useState<ModelInventory | null>(null);
  const [inventoryFailed, setInventoryFailed] = useState(false);
  const [modelKey, setModelKey] = useState('');
  const [effort, setEffort] = useState('');
  const [draft, setDraft] = useState(() => sessionStorage.getItem(DRAFT_KEY) ?? '');
  useEffect(() => {
    if (draft) sessionStorage.setItem(DRAFT_KEY, draft);
    else sessionStorage.removeItem(DRAFT_KEY);
  }, [draft]);
  const [live, setLive] = useState<LiveRun | null>(null);
  const [sending, setSending] = useState(false);
  const [steering, setSteering] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [listOpen, setListOpen] = useState(false);
  const [mobileList, setMobileList] = useState(() => matchMedia('(max-width: 1024px)').matches);
  const drawerOpen = mobileList && listOpen;
  const listToggleRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLElement>(null);
  const wasDrawerOpen = useRef(false);
  useEffect(() => {
    const media = matchMedia('(max-width: 1024px)');
    const sync = () => { setMobileList(media.matches); setListOpen(false); };
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);
  const unsub = useRef<(() => void) | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (drawerOpen) searchRef.current?.focus({ preventScroll: true });
    else if (wasDrawerOpen.current && mobileList) listToggleRef.current?.focus({ preventScroll: true });
    wasDrawerOpen.current = drawerOpen;
  }, [drawerOpen, mobileList]);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const messagesRef = useRef<HTMLDivElement>(null);
  const followerRef = useRef<ReturnType<typeof createTranscriptFollower> | null>(null);
  if (!followerRef.current) followerRef.current = createTranscriptFollower();
  const queryRef = useRef(query);
  queryRef.current = query;

  const loadSessions = useCallback((q = queryRef.current) => {
    const request = ++listGeneration.current;
    const view = openGeneration.current;
    const current = () => request === listGeneration.current && q === queryRef.current;
    api.sessions(q || undefined).then((items) => {
      if (current()) setSessions(items);
    }).catch((e: Error) => {
      if (current() && view === openGeneration.current) setError(e.message);
    });
  }, []);

  useEffect(() => {
    api.modes().then(setModes).catch(() => {});
    api.models().then((inv) => {
      setInventory(inv);
      setInventoryFailed(false);
      if (inv.current.model) setModelKey(`${inv.current.provider}::${inv.current.model}`);
    }).catch(() => setInventoryFailed(true));
  }, []);
  useEffect(() => {
    const id = setTimeout(() => loadSessions(query), 200);
    return () => clearTimeout(id);
  }, [query, loadSessions]);

  const openSession = useCallback(async (id: string | null) => {
    const generation = ++openGeneration.current;
    ++runGeneration.current;
    unsub.current?.();
    unsub.current = null;
    followerRef.current?.pin();
    setLive(null);
    setMessages([]);
    setError(null);
    setSending(false);
    setSteering(false);
    setOpening(id !== null);
    setActiveId(id);
    setListOpen(false);
    history.replaceState(null, '', id ? `#/chat/${encodeURIComponent(id)}` : '#/chat');
    if (!id) return;
    try {
      const msgs = await api.messages(id);
      if (generation !== openGeneration.current) return;
      setMessages(msgs);
      const running = (await api.runs()).find((r) => r.sessionId === id && ['running', 'waiting_for_approval', 'stopping'].includes(r.status));
      if (running && generation === openGeneration.current) attach(running.runId, id, generation);
    } catch (e) {
      if (generation === openGeneration.current) setError((e as Error).message);
    } finally {
      if (generation === openGeneration.current) setOpening(false);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (activeId) void openSession(activeId);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => () => {
    ++openGeneration.current;
    ++runGeneration.current;
    ++listGeneration.current;
    unsub.current?.();
    unsub.current = null;
  }, []);
  useEffect(() => {
    const box = messagesRef.current;
    const follower = followerRef.current;
    if (!box || !follower) return;
    const onScroll = () => follower.noteScroll(box);
    box.addEventListener('scroll', onScroll, { passive: true });
    return () => box.removeEventListener('scroll', onScroll);
  }, []);
  useEffect(() => {
    const box = messagesRef.current;
    if (box) followerRef.current?.reconcile(box);
  }, [messages, live?.text, live?.items.length]);

  const attach = (runId: string, sessionId: string, generation: number) => {
    if (generation !== openGeneration.current) return;
    const runEpoch = ++runGeneration.current;
    const current = () => generation === openGeneration.current && runEpoch === runGeneration.current;
    unsub.current?.();
    setLive({ runId, status: 'running', text: '', items: [], inputTokens: 0, outputTokens: 0 });
    unsub.current = subscribeRun(
      runId,
      (e) => {
        if (!current()) return;
        setLive((r) => (current() && r && r.runId === runId ? reduce(r, e) : r));
      },
      () => {
        if (!current()) return;
        api.messages(sessionId).then((m) => {
          if (!current()) return;
          setMessages(m);
          setLive((r) => !current() || !r || r.runId !== runId ? r :
            (r.items.length > 0 || r.status !== 'completed' ? { ...r, text: '' } : null));
        }).catch(() => {
          if (current()) setLive((r) => (current() && r && r.runId === runId && ACTIVE.has(r.status) ? { ...r, status: 'failed' } : r));
        });
        loadSessions();
      },
    );
  };

  const [provider, model] = modelKey ? modelKey.split('::') : ['', ''];
  const selectedModel = inventory?.models.find((m) => m.provider === provider && m.model === model);
  const externalBlocked = !!selectedModel?.external && !status?.settings.allowExternalAi;
  const busy = sending || (!!live && ACTIVE.has(live.status));

  const send = async (text = draft) => {
    const input = text.trim();
    if (!input || busy || opening || externalBlocked) return;
    const generation = openGeneration.current;
    const current = () => generation === openGeneration.current;
    ++runGeneration.current;
    unsub.current?.();
    unsub.current = null;
    setError(null);
    const localId = `local-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    setSending(true);
    try {
      let sessionId = activeId;
      if (!sessionId) {
        const s = await api.createSession();
        if (!current()) return;
        sessionId = s.id;
        setActiveId(s.id);
        history.replaceState(null, '', `#/chat/${encodeURIComponent(s.id)}`);
      }
      followerRef.current?.pin();
      setMessages((m) => [...m, { id: localId, role: 'user', content: input, createdAt: Date.now() }]);
      setDraft('');
      const run = await api.startRun({
        sessionId, input, mode,
        ...(model ? { model, provider } : {}),
        ...(effort && selectedModel?.reasoning ? { reasoningEffort: effort } : {}),
        idempotencyKey: localId,
      });
      if (!current()) return;
      attach(run.runId, sessionId, generation);
      loadSessions();
    } catch (e) {
      if (!current()) return;
      setMessages((m) => m.filter((x) => x.id !== localId));
      setDraft(input);
      setError(e instanceof ApiError ? `${e.code}: ${e.message}` : (e as Error).message);
    } finally {
      if (current()) setSending(false);
    }
  };

  const steer = async () => {
    const input = draft.trim();
    if (!live || !ACTIVE.has(live.status) || !input || steering) return;
    const generation = openGeneration.current;
    const runEpoch = runGeneration.current;
    const current = () => generation === openGeneration.current && runEpoch === runGeneration.current;
    setSteering(true);
    setError(null);
    try {
      followerRef.current?.pin();
      await api.steer(live.runId, input);
      if (current()) setDraft('');
    } catch (e) {
      if (current()) setError(e instanceof ApiError ? `${e.code}: ${e.message}` : (e as Error).message);
    } finally {
      if (current()) setSteering(false);
    }
  };

  const stop = () => {
    if (!live || !ACTIVE.has(live.status)) return;
    const generation = openGeneration.current;
    const runEpoch = runGeneration.current;
    const runId = live.runId;
    const current = () => generation === openGeneration.current && runEpoch === runGeneration.current;
    void api.stop(runId).then(() => {
      if (current()) setLive((r) => (current() && r?.runId === runId && ACTIVE.has(r.status) ? { ...r, status: 'stopping' } : r));
    }).catch((e: Error) => {
      if (current()) setError(e.message);
    });
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (drawerOpen && e.key === 'Escape') {
        e.preventDefault();
        setListOpen(false);
        return;
      }
      if (drawerOpen && e.key === 'Tab') {
        const focusable = Array.from(listRef.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled)') ?? []);
        const first = focusable[0], last = focusable[focusable.length - 1];
        if (first && last && (!listRef.current?.contains(document.activeElement) ||
            (e.shiftKey && document.activeElement === first) || (!e.shiftKey && document.activeElement === last))) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
        }
        return;
      }
      if (mod && e.shiftKey && e.key.toLowerCase() === 'o') {
        e.preventDefault();
        void openSession(null);
        inputRef.current?.focus();
      } else if (mod && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (mobileList) setListOpen(true);
        if (!mobileList || drawerOpen) searchRef.current?.focus();
      } else if (e.key === 'Escape' && busy) {
        stop();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const onComposerKey = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (live && ACTIVE.has(live.status)) void steer();
      else void send();
    }
  };

  const lastUser = useMemo(() => [...messages].reverse().find((m) => m.role === 'user'), [messages]);
  const active = sessions.find((s) => s.id === activeId);

  const rename = async () => {
    if (!active) return;
    const title = prompt(t('chat.rename'), active.title ?? '');
    if (title?.trim()) {
      await api.rename(active.id, title.trim());
      loadSessions();
    }
  };
  const remove = async () => {
    if (!active || !confirm(t('chat.deleteConfirm'))) return;
    const generation = openGeneration.current;
    try {
      await api.remove(active.id);
      if (generation === openGeneration.current) await openSession(null);
      loadSessions();
    } catch (e) {
      if (generation === openGeneration.current) setError((e as Error).message);
    }
  };
  const fork = async () => {
    if (!activeId) return;
    const generation = openGeneration.current;
    try {
      const s = await api.fork(activeId);
      if (generation === openGeneration.current) await openSession(s.id);
      loadSessions();
    } catch (e) {
      if (generation === openGeneration.current) setError((e as Error).message);
    }
  };

  const statusKey = live ? ({ running: 'run.running', waiting: 'run.waiting', stopping: 'run.stopping', completed: 'run.completed', failed: 'run.failed', cancelled: 'run.cancelled' } as const)[live.status] : null;
  const cost = live ? fmtCost(inventory, model, provider, live.inputTokens, live.outputTokens) : null;

  return (
    <div className={`chat ${drawerOpen ? 'list-open' : ''}`}>
      {drawerOpen && <button type="button" className="session-scrim" tabIndex={-1} aria-label={t('common.close')} onClick={() => setListOpen(false)} />}
      <section ref={listRef} id="agent-session-list" className="session-list" aria-label={t('chat.search')} inert={mobileList && !drawerOpen}>
        <div className="session-tools">
          {mobileList && <button type="button" className="btn ghost session-close" onClick={() => setListOpen(false)}>{t('common.close')}</button>}
          <button className="btn primary block" onClick={() => void openSession(null)} title="Ctrl+Shift+O">
            <Icon d="M12 5v14M5 12h14" /> {t('chat.new')}
          </button>
          <input ref={searchRef} type="search" placeholder={t('chat.search')} aria-label={t('chat.search')} value={query} onChange={(e) => setQuery(e.target.value)} />
        </div>
        <ul>
          {sessions.length === 0 && <li className="muted pad">{t('chat.noSessions')}</li>}
          {sessions.map((s) => (
            <li key={s.id}>
              <button className={s.id === activeId ? 'session active' : 'session'} onClick={() => void openSession(s.id)} aria-current={s.id === activeId}>
                <span className="title">{s.parentId && '↳ '}{s.title || s.id}</span>
                <span className="meta">{s.updatedAt ? new Date(s.updatedAt).toLocaleString() : ''}</span>
              </button>
            </li>
          ))}
        </ul>
      </section>
      <section className="conversation" inert={drawerOpen}>
        <div className="conv-head">
          <button ref={listToggleRef} className="icon-btn list-toggle" onClick={() => setListOpen((v) => !v)} aria-label={t('chat.search')} aria-expanded={drawerOpen} aria-controls="agent-session-list"><Icon d="M4 6h16M4 12h10M4 18h7" /></button>
          <span className="conv-title">{active?.title || (activeId ? activeId : t('chat.new'))}</span>
          <div className="spacer" />
          {statusKey && <span className={`pill run-${live!.status}`} role="status">{t(statusKey)}</span>}
          {activeId && caps?.fork && <button className="btn ghost sm" onClick={() => void fork()}>{t('chat.fork')}</button>}
          {active && <button className="btn ghost sm" onClick={() => void rename()}>{t('chat.rename')}</button>}
          {active && <button className="btn ghost sm danger" onClick={() => void remove()}>{t('chat.delete')}</button>}
        </div>
        <div className="messages" aria-live="polite" ref={messagesRef}>
          {opening && <p className="empty" role="status">{t('common.loading')}</p>}
          {!opening && messages.length === 0 && !live && <p className="empty">{t('chat.empty')}</p>}
          {messages.filter((m) => m.role === 'user' || m.role === 'assistant').map((m) => (
            <article key={m.id} className={`msg ${m.role}`}>
              {m.role === 'assistant' ? <Markdown text={m.content} /> : <p className="plain">{m.content}</p>}
              <div className="msg-actions">
                <button className="link" onClick={() => void navigator.clipboard?.writeText(m.content)}>{t('chat.copy')}</button>
                {m.role === 'user' && m === lastUser && !busy && <button className="link" onClick={() => { setDraft(m.content); inputRef.current?.focus(); }}>{t('chat.edit')}</button>}
                {m.role === 'user' && m === lastUser && !busy && <button className="link" onClick={() => void send(m.content)}>{t('chat.regenerate')}</button>}
              </div>
            </article>
          ))}
          {live && (
            <article className="msg assistant live">
              {live.items.map((it, i) => <LiveItemView key={`${live.runId}:${i}`} item={it} runId={live.runId} />)}
              {live.text && <Markdown text={live.text} />}
              {busy && !live.text && <span className="typing" aria-label={t('run.running')}><i /><i /><i /></span>}
            </article>
          )}
        </div>
        {error && <div className="banner error" role="alert">{error}<button className="link" onClick={() => setError(null)}>{t('common.close')}</button></div>}
        {externalBlocked && <div className="banner warn" role="status">{t('chat.externalBlocked')}</div>}
        <div className="composer">
          <div className="composer-opts">
            <label>
              <span className="sr-only">{t('chat.mode')}</span>
              <select aria-label={t('chat.mode')} value={mode} onChange={(e) => { modeTouched.current = true; setMode(e.target.value as ModeId); }}>
                {modes.map((m) => <option key={m.id} value={m.id} disabled={!m.available}>{t(`mode.${m.id}` as TKey)}{m.available ? '' : ` — ${t('status.notConnected')}`}</option>)}
              </select>
            </label>
            <label>
              <span className="sr-only">{t('chat.model')}</span>
              <select aria-label={t('chat.model')} value={modelKey} onChange={(e) => setModelKey(e.target.value)} disabled={!caps?.modelSelection}>
                {inventory?.models.map((m) => (
                  <option key={`${m.provider}::${m.model}`} value={`${m.provider}::${m.model}`}>
                    {m.model} · {m.providerLabel}{m.external ? ` · ${t('chat.external')}` : ''}
                  </option>
                ))}
              </select>
            </label>
            {inventoryFailed
              ? <span className="pill danger">{t('chat.modelsError')}</span>
              : inventory && inventory.models.length === 0
                ? <span className="pill muted">{t('chat.modelUnavailable')}</span>
                : null}
            <label title={selectedModel?.reasoning ? '' : t('chat.reasoningUnsupported')}>
              <span className="sr-only">{t('chat.reasoning')}</span>
              <select aria-label={t('chat.reasoning')} value={effort} onChange={(e) => setEffort(e.target.value)} disabled={!selectedModel?.reasoning || !caps?.reasoningOptions}>
                <option value="">{t('chat.reasoning')}: {t('chat.reasoningDefault')}</option>
                <option value="low">low</option><option value="medium">medium</option><option value="high">high</option>
              </select>
            </label>
            <div className="spacer" />
            <span className="usage" title={t('chat.tokens')}>
              {t('chat.tokens')}: {live ? `${live.inputTokens.toLocaleString()} / ${live.outputTokens.toLocaleString()}` : '—'}
              {' · '}{t('chat.cost')}: {cost ?? t('chat.costUnknown')}
              {' · '}{t('chat.context')}: {selectedModel?.contextWindow ? selectedModel.contextWindow.toLocaleString() : t('chat.contextUnknown')}
            </span>
          </div>
          <div className="composer-row">
            <button className="icon-btn" disabled title={t('chat.attach')} aria-label={t('chat.attach')}><Icon d="M16 8l-7 7a3 3 0 0 1-4-4l8-8a5 5 0 0 1 7 7l-8 8" /></button>
            <textarea ref={inputRef} rows={1} value={draft} placeholder={t('chat.placeholder')} aria-label={t('chat.placeholder')} onChange={(e) => setDraft(e.target.value)} onKeyDown={onComposerKey} />
            {busy ? (
              <>
                <button className="icon-btn" disabled title={t('chat.pause')} aria-label={t('chat.pause')}><Icon d="M9 5v14M15 5v14" /></button>
                <button className="btn primary" onClick={() => void steer()} disabled={!draft.trim() || steering} title={t('chat.steerHelp')}>{t('chat.steer')}</button>
                <button className="btn danger" onClick={stop} title="Esc">{t('chat.stop')}</button>
              </>
            ) : (
              <button className="btn primary" onClick={() => void send()} disabled={opening || !draft.trim() || externalBlocked}>{t('chat.send')}</button>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}

function LiveItemView({ item, runId }: { item: LiveItem; runId: string }) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [answer, setAnswer] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [err, setErr] = useState<string | null>(null);
  if (item.kind === 'tool') {
    return (
      <div className={`event tool ${item.state}`}>
        <Icon d="M14 6a4 4 0 0 0-5 5l-6 6 3 3 6-6a4 4 0 0 0 5-5l-2 2-3-3z" size={14} />
        <code>{item.tool}</code>
        {item.preview && <span className="preview">{item.preview}</span>}
        {item.progress && <span className="preview">{item.progress}</span>}
        <span className="state">{t(`tool.${item.state}` as TKey)}{item.durationMs !== undefined ? ` · ${item.durationMs}ms` : ''}</span>
      </div>
    );
  }
  if (item.kind === 'subagent') {
    return <div className={`event tool ${item.state}`}><strong>{t('subagent')}</strong> <span className="preview">{item.goal}</span> <span className="state">{t(`tool.${item.state}` as TKey)}</span></div>;
  }
  if (item.kind === 'steer') return <div className="event note info" role="status">{t(item.accepted ? 'chat.steerAccepted' : 'chat.steerRejected')}</div>;
  if (item.kind === 'reasoning') return <details className="event reasoning"><summary>{t('reasoning.summary')}</summary><p>{item.text}</p></details>;
  if (item.kind === 'note') return <div className={`event note ${item.tone}`} role={item.tone === 'error' ? 'alert' : 'status'}>{item.tone === 'warn' ? `${t('policy.violation')} — ` : ''}{item.text}</div>;
  if (item.kind === 'clarification') {
    const respond = async (value: string) => {
      setBusy(true);
      setErr(null);
      try {
        await api.clarify(runId, item.requestId, value);
      } catch (e) {
        setErr(e instanceof ApiError ? `${e.code}: ${e.message}` : (e as Error).message);
      } finally {
        setBusy(false);
      }
    };
    return (
      <div className="event approval" role="group" aria-label={t('clarify.title')}>
        <strong>{t('clarify.title')}</strong>
        <p>{item.question}</p>
        {item.resolved ? (
          <p className="muted">{t('clarify.answered')}{item.resolved.answer ? `: ${item.resolved.answer}` : ''}</p>
        ) : (
          <div className="row">
            {item.choices.length > 0 ? item.multiSelect ? (
              <>
                {item.choices.map((choice) => (
                  <label key={choice}>
                    <input type="checkbox" checked={selected.includes(choice)} disabled={busy} onChange={(e) => { const checked = e.target.checked; setSelected(previous => checked ? [...previous, choice] : previous.filter(value => value !== choice)); }} /> {choice}
                  </label>
                ))}
                <button className="btn sm primary" disabled={busy || selected.length === 0} onClick={() => void respond(JSON.stringify(item.choices.filter(choice => selected.includes(choice))))}>{t('clarify.submit')}</button>
              </>
            ) : item.choices.map((choice) => (
              <button key={choice} className="btn sm primary" disabled={busy} onClick={() => void respond(choice)}>{choice}</button>
            )) : (
              <>
                <input value={answer} placeholder={t('clarify.placeholder')} onChange={(e) => setAnswer(e.target.value)} disabled={busy} />
                <button className="btn sm primary" disabled={busy || !answer.trim()} onClick={() => void respond(answer)}>{t('clarify.submit')}</button>
              </>
            )}
          </div>
        )}
        {err && <p className="error" role="alert">{err}</p>}
      </div>
    );
  }
  const respond = async (choice: string) => {
    setBusy(true);
    setErr(null);
    try {
      await api.approve(runId, item.requestId, choice);
    } catch (e) {
      setErr(e instanceof ApiError ? `${e.code}: ${e.message}` : (e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="event approval" role="group" aria-label={t('approval.title')}>
      <strong>{t('approval.title')}</strong> <code>{item.tool}</code>
      <p>{item.description}</p>
      {item.command && <pre><code>{item.command}</code></pre>}
      {item.resolved ? (
        <p className="muted">{item.resolved.by === 'policy' ? t('approval.byPolicy') : t(`approval.${item.resolved.choice}` as TKey) ?? item.resolved.choice}</p>
      ) : (
        <div className="row">
          {item.choices.map((c) => (
            <button key={c} className={`btn sm ${c === 'deny' ? 'danger' : 'primary'}`} disabled={busy} onClick={() => void respond(c)}>{t(`approval.${c}` as TKey) ?? c}</button>
          ))}
        </div>
      )}
      {err && <p className="error" role="alert">{err}</p>}
    </div>
  );
}
