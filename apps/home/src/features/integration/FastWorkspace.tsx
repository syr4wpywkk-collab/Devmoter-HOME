import { useEffect, useRef, useState } from "react";
import { FAST_CHAT_MAX_TEXT_BYTES, HOME_API_PREFIX, isObject, parseFastExecution, isFastTurnFinished, parseFastApprovalPreviews, type FastApprovalPreview, type FastExecution, type HomeAuthStatus } from "@devmoter/contracts";
import { useI18n } from "../../i18n/I18nProvider.tsx";
import type { MessageKey } from "../../i18n/messages.ts";
import type { projectFastWorkspace } from "../../../server/fast-workspace.ts";

import { classifySendReply, validChatText, type SendOutcome } from "./fast-chat-client.ts";

type Workspace = NonNullable<ReturnType<typeof projectFastWorkspace>> & { chat?: { historyEnabled: boolean; sendEnabled: boolean; interruptEnabled?: boolean; declineEnabled?: boolean; acceptEnabled?: boolean } };
type State = { kind: "loading" | "unavailable" | "unauthorized" } | { kind: "ready"; data: Workspace };
const BACKENDS = ["codex", "opencode", "devin"] as const;
const nullableText = (v: unknown) => v === null || typeof v === "string";
const nullableBoolean = (v: unknown) => v === null || typeof v === "boolean";
const nullableCount = (v: unknown) => v === null || (typeof v === "number" && Number.isSafeInteger(v) && v >= 0);
function validWorkspace(v: unknown): v is Workspace {
  return isObject(v) && v.schemaVersion === 1 && v.module === "fast" && v.mode === "read-only" &&
    (v.chat === undefined || (isObject(v.chat) && typeof v.chat.historyEnabled === "boolean" && typeof v.chat.sendEnabled === "boolean" && (!v.chat.sendEnabled || v.chat.historyEnabled) && (v.chat.interruptEnabled === undefined || (typeof v.chat.interruptEnabled === "boolean" && (!v.chat.interruptEnabled || v.chat.historyEnabled))) && (v.chat.declineEnabled === undefined || (typeof v.chat.declineEnabled === "boolean" && (!v.chat.declineEnabled || v.chat.historyEnabled))) && (v.chat.acceptEnabled === undefined || (typeof v.chat.acceptEnabled === "boolean" && (!v.chat.acceptEnabled || (v.chat.historyEnabled === true && v.chat.declineEnabled === true)))))) &&
    nullableText(v.generatedAt) && nullableCount(v.total) && nullableCount(v.active) &&
    Array.isArray(v.backends) && v.backends.length === 3 &&
    v.backends.every((b, i) => isObject(b) && b.id === BACKENDS[i] && nullableBoolean(b.available) && nullableCount(b.total) && nullableCount(b.active)) &&
    Array.isArray(v.sessions) && v.sessions.length <= 20 && v.sessions.every(s =>
      isObject(s) && typeof s.id === "string" && BACKENDS.some(id => id === s.backend) &&
      nullableText(s.title) && nullableBoolean(s.active) && nullableText(s.updatedAt));
}

export function FastWorkspace({ auth }: { auth?: HomeAuthStatus | null } = {}) {
  const { t, formatTime } = useI18n();
  const [state, setState] = useState<State>({ kind: "loading" });
  const [revision, setRevision] = useState(0);
  const [filter, setFilter] = useState<string>("all");
  const [search, setSearch] = useState("");
  const [thread, setThread] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    setState({ kind: "loading" });
    const timeout = setTimeout(() => controller.abort(), 10000);
    let disposed = false;
    void (async () => {
      try {
        const response = await fetch(`${HOME_API_PREFIX}/workspaces/fast/sessions`, {
          credentials: "same-origin", cache: "no-store", signal: controller.signal,
          headers: { accept: "application/json" }
        });
        if (disposed) return;
        if (response.status === 401 || response.status === 403) {
          setState({ kind: "unauthorized" }); return;
        }
        if (!response.ok) throw new Error("unavailable");
        const data: unknown = await response.json();
        if (!validWorkspace(data)) throw new Error("invalid response");
        if (!disposed) setState({ kind: "ready", data });
      } catch {
        if (!disposed) setState({ kind: "unavailable" });
      } finally { clearTimeout(timeout); }
    })();
    return () => { disposed = true; clearTimeout(timeout); controller.abort(); };
  }, [revision]);
  const data = state.kind === "ready" ? state.data : null;
  const query = search.trim().toLowerCase();
  const sessions = (data?.sessions.filter(s =>
    (filter === "all" || s.backend === filter) &&
    (!query || (s.title ?? s.id).toLowerCase().includes(query) || s.id.toLowerCase().includes(query) || s.backend.toLowerCase().includes(query))
  ) ?? []).slice(0, 3);
  return <section className="dm-card" aria-labelledby="fast-workspace-title">
    <div className="dm-card-title-row">
      <h2 id="fast-workspace-title">{t("workspace.fast.title")}</h2>
      <button type="button" className="dm-button" onClick={() => { setState({ kind: "loading" }); setRevision(n => n + 1); }}>{t("workspace.fast.refresh")}</button>
    </div>
    {state.kind === "unauthorized" ? (
      <div role="status">
        <p>{t("workspace.fast.unauthorized")}</p>
        <p className="dm-muted">{t("workspace.fast.unauthorizedReason")}</p>
        <p className="dm-muted">{auth?.mode === "required" ? t("workspace.fast.authSignInHint") : t("workspace.fast.authDisabledHint")}</p>
        <p>
          <a className="dm-button" href="#/settings">{t("workspace.fast.openSettings")}</a>{" "}
          <a className="dm-button" href="#/help">{t("workspace.fast.openHelp")}</a>
        </p>
      </div>
    ) : state.kind !== "ready" ? <p role="status">{t(`workspace.fast.${state.kind}` as MessageKey)}</p> : null}
    {data ? <>
      <div className="dm-operation__metrics">
        {data.backends.map(b => <div className="dm-metric" key={b.id}>
          <span>{b.id}</span><strong>{b.total ?? "—"}</strong>
          <small>{b.available === true ? t("workspace.fast.available") : b.available === false ? t("workspace.fast.unavailable") : t("integration.unknownShort")}</small>
        </div>)}
      </div>
      <div className="dm-card-title-row">
        <input type="search" value={search} onChange={e => setSearch(e.target.value)} placeholder={t("workspace.fast.searchPlaceholder")} aria-label={t("workspace.fast.searchPlaceholder")} />
        <label>{t("workspace.fast.backend")} <select value={filter} onChange={e => setFilter(e.target.value)}>
          <option value="all">{t("workspace.fast.all")}</option>
          {BACKENDS.map(id => <option key={id} value={id}>{id}</option>)}
        </select></label>
      </div>
      {sessions.length ? <ul className="dm-entity-list">
        {sessions.map(s => <li key={s.backend + ":" + s.id}>
          <span>{s.backend === "codex" && data.chat?.historyEnabled === true && /^[A-Za-z0-9_-]{1,128}$/.test(s.id) ? <button type="button" className="dm-button" onClick={() => setThread(s.id)}>{s.title ?? s.id}</button> : s.title ?? s.id} <small className="dm-muted">{s.backend}</small></span>
          <span className="dm-muted">{s.active === true ? t("integration.active") : ""} {s.updatedAt ? formatTime(s.updatedAt) : "—"}</span>
        </li>)}
      </ul> : <p>{t("workspace.fast.noSessions")}</p>}
      <p className="dm-muted"><a href="#/activity">{t("workspace.fast.viewActivity")}</a></p>
      {thread && data.chat?.historyEnabled ? <ThreadHistory key={thread} threadId={thread} sendEnabled={data.chat.sendEnabled} interruptEnabled={data.chat.interruptEnabled === true} declineEnabled={data.chat.declineEnabled === true} acceptEnabled={data.chat.acceptEnabled === true} onClose={() => setThread(null)} /> : null}
    </> : null}
  </section>;
}

function ThreadHistory({ threadId, sendEnabled, interruptEnabled, declineEnabled, acceptEnabled, onClose }: { threadId: string; sendEnabled: boolean; interruptEnabled: boolean; declineEnabled: boolean; acceptEnabled: boolean; onClose: () => void }) {
  const { t } = useI18n();
  const [result, setResult] = useState<{ messages: { role: "user" | "assistant"; text: string }[]; truncated: boolean; execution: FastExecution | null; approvals: FastApprovalPreview[] } | null>(null);
  const [status, setStatus] = useState<"loading" | "unavailable" | "unauthorized" | "ready">("loading");
  const [revision, setRevision] = useState(0);
  const [watch, setWatch] = useState<{ until: number; turnId: string | null } | null>(null);
  const refresh = () => { setResult(null); setStatus("loading"); setRevision(n => n + 1); };
  const startWatch = (turnId: string | null) => {
    if (document.visibilityState !== "visible") return;
    setWatch({ until: Date.now() + 30000, turnId });
    setStatus("loading");
    setRevision(n => n + 1);
  };
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState !== "visible") setWatch(null);
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);
  useEffect(() => {
    if (!watch) return;
    const remaining = watch.until - Date.now();
    if (remaining <= 0 || document.visibilityState !== "visible" || status === "unauthorized" || status === "unavailable" ||
        (status === "ready" && watch.turnId && isFastTurnFinished(result?.execution ?? null, watch.turnId))) {
      setWatch(null);
      return;
    }
    const timer = setTimeout(() => {
      if (document.visibilityState !== "visible" || Date.now() >= watch.until) { setWatch(null); return; }
      if (status === "ready") { setStatus("loading"); setRevision(n => n + 1); }
    }, status === "ready" ? Math.min(3000, remaining) : remaining);
    return () => clearTimeout(timer);
  }, [watch, status, result]);
  useEffect(() => {
    const controller = new AbortController();
    let disposed = false;
    const timeout = setTimeout(() => controller.abort(), 20000);
    void (async () => {
      try {
        const reply = await fetch(`${HOME_API_PREFIX}/workspaces/fast/chat/read`, {
          method: "POST", credentials: "same-origin", cache: "no-store", signal: controller.signal,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ version: 1, backend: "codex", action: "read-thread", threadId })
        });
        if (disposed) return;
        if (reply.status === 401 || reply.status === 403) { setResult(null); setStatus("unauthorized"); return; }
        if (!reply.ok) throw new Error("unavailable");
        const data: unknown = await reply.json();
        if (!isObject(data) || data.threadId !== threadId || data.version !== 1 || data.backend !== "codex" ||
            typeof data.truncated !== "boolean" || !Array.isArray(data.messages) || data.messages.length > 100) throw new Error("invalid");
        const messages: { role: "user" | "assistant"; text: string }[] = [];
        let total = 0;
        for (const item of data.messages) {
          if (!isObject(item) || (item.role !== "user" && item.role !== "assistant") || typeof item.text !== "string" || item.text.length > 8192) throw new Error("invalid");
          total += item.text.length;
          if (total > 65536) throw new Error("invalid");
          messages.push({ role: item.role, text: item.text });
        }
        const execution = data.execution === undefined ? null : parseFastExecution(data.execution);
        if (data.execution !== undefined && !execution) throw new Error("invalid execution");
        const approvals = data.approvals === undefined ? [] : parseFastApprovalPreviews(data.approvals, execution?.turnId ?? null);
        if (!approvals) throw new Error("invalid approvals");
        if (!disposed) { setResult({ messages, truncated: data.truncated, execution, approvals }); setStatus("ready"); }
      } catch { if (!disposed) { setResult(null); setStatus("unavailable"); } }
      finally { clearTimeout(timeout); }
    })();
    return () => { disposed = true; clearTimeout(timeout); controller.abort(); };
  }, [threadId, revision]);
  return <section aria-label={t("workspace.fast.history")}>
    <div className="dm-card-title-row"><h3>{t("workspace.fast.history")}</h3><button className="dm-button" type="button" disabled={status === "loading"} onClick={refresh}>{t("workspace.fast.refresh")}</button><button className="dm-button" type="button" onClick={onClose}>{t("workspace.fast.closeHistory")}</button></div>
    <button type="button" className="dm-button" disabled={!watch && status !== "ready"} onClick={() => watch ? setWatch(null) : startWatch(null)}>{t(watch ? "workspace.fast.stopWatch" : "workspace.fast.startWatch")}</button>
    {watch ? <p className="dm-muted" role="status">{t("workspace.fast.watching")}</p> : null}
    {result?.execution ? <p role="status">{t(`workspace.fast.execution.${result.execution.state}` as MessageKey)}</p> : null}
    {status !== "ready" ? <p role="status">{t(`workspace.fast.${status}` as MessageKey)}</p> : null}
    {result?.truncated ? <p className="dm-muted">{t("workspace.fast.historyTruncated")}</p> : null}
    {result?.messages.map((m, i) => <div className="dm-card" key={i}><strong>{m.role === "user" ? t("workspace.fast.you") : "Codex"}</strong><pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{m.text}</pre></div>)}
    {declineEnabled && result?.approvals.length ? <section aria-label={t("workspace.fast.approvals")}><h4>{t("workspace.fast.approvals")}</h4><p className="dm-muted">{t(acceptEnabled ? "workspace.fast.approvalLimitedAccept" : "workspace.fast.approvalsReadOnlyAccept")}</p>{result.approvals.map(item => <ApprovalDecline key={item.approvalId} item={item} threadId={threadId} allowAccept={acceptEnabled} ready={status === "ready"} onSettled={() => { setWatch(null); setStatus("loading"); setRevision(n => n + 1); }} />)}</section> : null}
    {interruptEnabled && result?.execution?.turnId ? <InterruptControl key={result.execution.turnId} threadId={threadId} execution={result.execution} ready={status === "ready"} onSettled={() => { setWatch(null); setStatus("loading"); setRevision(n => n + 1); }} /> : null}
    {sendEnabled ? <ChatComposer threadId={threadId} ready={status === "ready" && !watch && !["running", "waiting_for_approval", "waiting_for_input"].includes(result?.execution?.state ?? "")} onSettled={(turnId) => turnId ? startWatch(turnId) : refresh()} /> : null}
  </section>;
}

function ChatComposer({ threadId, ready, onSettled }: { threadId: string; ready: boolean; onSettled: (turnId: string | null) => void }) {
  const { t } = useI18n();
  const [draft, setDraft] = useState("");
  const [outcome, setOutcome] = useState<SendOutcome | "idle" | "sending">("idle");
  const [uncertainId, setUncertainId] = useState<string | null>(null);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => { const controller = pending.current; pending.current = null; controller?.abort(); }, []);
  const bytes = new TextEncoder().encode(draft).length;
  async function send() {
    if (!ready || pending.current || outcome === "unknown" || !validChatText(draft)) return;
    const requestId = globalThis.crypto?.randomUUID?.();
    if (!requestId) { setOutcome("not-dispatched"); return; }
    const controller = new AbortController();
    pending.current = controller;
    setOutcome("sending");
    const timeout = setTimeout(() => controller.abort(), 55000);
    let next: SendOutcome = "unknown";
    let acceptedTurn: string | null = null;
    try {
      const reply = await fetch(`${HOME_API_PREFIX}/workspaces/fast/chat/send`, {
        method: "POST", credentials: "same-origin", cache: "no-store", signal: controller.signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ version: 1, backend: "codex", action: "send-message", threadId, requestId, text: draft })
      });
      const value: unknown = await reply.json();
      next = classifySendReply(reply.status, value, requestId);
      if (next === "accepted" && isObject(value) && typeof value.turnId === "string") acceptedTurn = value.turnId;
    } catch { /* Unknown delivery: never automatically resend. */ }
    finally { clearTimeout(timeout); }
    if (pending.current !== controller) return;
    pending.current = null;
    setOutcome(next);
    if (next === "accepted") setDraft("");
    if (next === "unknown") setUncertainId(requestId);
    onSettled(acceptedTurn); // Revalidate session and refresh; never repeat a send.
  }
  return <form onSubmit={event => { event.preventDefault(); void send(); }}>
    <label>{t("workspace.fast.prompt")}<textarea value={draft} onChange={e => setDraft(e.target.value)} disabled={outcome === "sending" || outcome === "unknown" || !ready} rows={4} /></label>
    <p className="dm-muted">{bytes} / {FAST_CHAT_MAX_TEXT_BYTES} B</p>
    <button type="submit" className="dm-button" disabled={!ready || outcome === "sending" || outcome === "unknown" || !validChatText(draft)}>{t("workspace.fast.send")}</button>
    {outcome !== "idle" ? <p role="status">{t(`workspace.fast.sendOutcome.${outcome}` as MessageKey)}</p> : null}
    {uncertainId ? <p className="dm-muted">{t("workspace.fast.requestId")}: <code>{uncertainId}</code></p> : null}
    {outcome === "unknown" ? <button type="button" className="dm-button" disabled={!ready} onClick={() => { setDraft(""); setUncertainId(null); setOutcome("idle"); }}>{t("workspace.fast.ackUnknown")}</button> : null}
  </form>;
}

function InterruptControl({ threadId, execution, ready, onSettled }: { threadId: string; execution: FastExecution; ready: boolean; onSettled: () => void }) {
  const { t } = useI18n();
  const [state, setState] = useState<"idle" | "sending" | "accepted" | "unknown" | "not-dispatched">("idle");
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => { const controller = pending.current; pending.current = null; controller?.abort(); }, []);
  const active = ["running", "waiting_for_approval", "waiting_for_input"].includes(execution.state);
  async function stop() {
    const turnId = execution.turnId;
    if (!ready || !active || !turnId || pending.current || state !== "idle") return;
    const controller = new AbortController();
    pending.current = controller;
    setState("sending");
    const timeout = setTimeout(() => controller.abort(), 20000);
    let outcome: "accepted" | "unknown" | "not-dispatched" = "unknown";
    try {
      const reply = await fetch(`${HOME_API_PREFIX}/workspaces/fast/chat/interrupt`, {
        method: "POST", credentials: "same-origin", cache: "no-store", signal: controller.signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ version: 1, backend: "codex", action: "interrupt-turn", threadId, turnId })
      });
      const value: unknown = await reply.json();
      if (isObject(value)) {
        if (reply.status === 200 && value.version === 1 && value.backend === "codex" && value.accepted === true && value.threadId === threadId && value.turnId === turnId) outcome = "accepted";
        else if (!reply.ok && value.outcome === "not-dispatched") outcome = "not-dispatched";
      }
    } catch { /* Do not repeat an uncertain interrupt. */ }
    finally { clearTimeout(timeout); }
    if (pending.current !== controller) return;
    pending.current = null;
    setState(outcome);
    onSettled();
  }
  return <div>
    <button type="button" className="dm-button" disabled={!ready || !active || state !== "idle"} onClick={() => void stop()}>{t("workspace.fast.interrupt")}</button>
    {state !== "idle" ? <p role="status">{t(`workspace.fast.interruptOutcome.${state}` as MessageKey)}</p> : null}
  </div>;
}

function ApprovalDecline({ item, threadId, allowAccept, ready, onSettled }: { item: FastApprovalPreview; threadId: string; allowAccept: boolean; ready: boolean; onSettled: () => void }) {
  const { t } = useI18n();
  const [state, setState] = useState<"idle" | "sending" | "accepted" | "unknown" | "not-dispatched">("idle");
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => { const controller = pending.current; pending.current = null; controller?.abort(); }, []);
  const [reviewed, setReviewed] = useState(false);
  const canAccept = allowAccept && item.safety === "review-required" && Boolean(item.review);
  async function decide(accepting: boolean) {
    if (!ready || pending.current || state !== "idle" || (accepting && (!canAccept || !reviewed))) return;
    const controller = new AbortController();
    pending.current = controller;
    setState("sending");
    const timeout = setTimeout(() => controller.abort(), 20000);
    let outcome: "accepted" | "unknown" | "not-dispatched" = "unknown";
    try {
      const reply = await fetch(`${HOME_API_PREFIX}/workspaces/fast/chat/${accepting ? "accept" : "decline"}`, {
        method: "POST", credentials: "same-origin", cache: "no-store", signal: controller.signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ version: 1, backend: "codex", action: accepting ? "accept-approval" : "decline-approval", threadId, turnId: item.turnId, approvalId: item.approvalId })
      });
      const value: unknown = await reply.json();
      if (isObject(value)) {
        if (reply.status === 200 && value.version === 1 && value.backend === "codex" && value.accepted === true && value.threadId === threadId && value.turnId === item.turnId && value.approvalId === item.approvalId) outcome = "accepted";
        else if (!reply.ok && value.outcome === "not-dispatched") outcome = "not-dispatched";
      }
    } catch { /* Unknown delivery: never automatically retry. */ }
    finally { clearTimeout(timeout); }
    if (pending.current !== controller) return;
    pending.current = null;
    setState(outcome);
    onSettled();
  }
  return <div className="dm-card">
    <strong>{t(item.kind === "command" ? "workspace.fast.approvalCommand" : "workspace.fast.approvalFile")}</strong>
    {item.review ? <><p>{t("workspace.fast.reviewCommand")}</p><pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{item.review.command}</pre><p>{t("workspace.fast.reviewCwd")}</p><pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{item.review.cwd}</pre>{item.review.reason ? <p>{item.review.reason}</p> : null}</> : item.description ? <pre>{item.description}</pre> : null}
    <p role="status">{t(`workspace.fast.approvalSafety.${item.safety}` as MessageKey)}</p>
    <button type="button" className="dm-button" disabled={!ready || state !== "idle"} onClick={() => void decide(false)}>{t("workspace.fast.decline")}</button>
    {canAccept ? <><label><input type="checkbox" checked={reviewed} disabled={!ready || state !== "idle"} onChange={e => setReviewed(e.target.checked)} />{t("workspace.fast.reviewConfirm")}</label><button type="button" className="dm-button" disabled={!ready || !reviewed || state !== "idle"} onClick={() => void decide(true)}>{t("workspace.fast.acceptOnce")}</button></> : null}
    {state !== "idle" ? <p role="status">{t(`workspace.fast.approvalOutcome.${state}` as MessageKey)}</p> : null}
  </div>;
}
