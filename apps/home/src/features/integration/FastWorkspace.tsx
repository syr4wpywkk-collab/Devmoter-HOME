import { useEffect, useRef, useState } from "react";
import { FAST_CHAT_MAX_TEXT_BYTES, HOME_API_PREFIX, isObject } from "@devmoter/contracts";
import { useI18n } from "../../i18n/I18nProvider.tsx";
import type { MessageKey } from "../../i18n/messages.ts";
import type { projectFastWorkspace } from "../../../server/fast-workspace.ts";

import { classifySendReply, validChatText, type SendOutcome } from "./fast-chat-client.ts";

type Workspace = NonNullable<ReturnType<typeof projectFastWorkspace>> & { chat?: { historyEnabled: boolean; sendEnabled: boolean } };
type State = { kind: "loading" | "unavailable" | "unauthorized" } | { kind: "ready"; data: Workspace };
const BACKENDS = ["codex", "opencode", "devin"] as const;
const nullableText = (v: unknown) => v === null || typeof v === "string";
const nullableBoolean = (v: unknown) => v === null || typeof v === "boolean";
const nullableCount = (v: unknown) => v === null || (typeof v === "number" && Number.isSafeInteger(v) && v >= 0);
function validWorkspace(v: unknown): v is Workspace {
  return isObject(v) && v.schemaVersion === 1 && v.module === "fast" && v.mode === "read-only" &&
    (v.chat === undefined || (isObject(v.chat) && typeof v.chat.historyEnabled === "boolean" && typeof v.chat.sendEnabled === "boolean" && (!v.chat.sendEnabled || v.chat.historyEnabled))) &&
    nullableText(v.generatedAt) && nullableCount(v.total) && nullableCount(v.active) &&
    Array.isArray(v.backends) && v.backends.length === 3 &&
    v.backends.every((b, i) => isObject(b) && b.id === BACKENDS[i] && nullableBoolean(b.available) && nullableCount(b.total) && nullableCount(b.active)) &&
    Array.isArray(v.sessions) && v.sessions.length <= 20 && v.sessions.every(s =>
      isObject(s) && typeof s.id === "string" && BACKENDS.some(id => id === s.backend) &&
      nullableText(s.title) && nullableBoolean(s.active) && nullableText(s.updatedAt));
}

export function FastWorkspace() {
  const { t, formatTime } = useI18n();
  const [state, setState] = useState<State>({ kind: "loading" });
  const [revision, setRevision] = useState(0);
  const [filter, setFilter] = useState<string>("all");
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
  const sessions = data?.sessions.filter(s => filter === "all" || s.backend === filter) ?? [];
  return <section className="dm-card" aria-labelledby="fast-workspace-title">
    <div className="dm-card-title-row">
      <h2 id="fast-workspace-title">{t("workspace.fast.title")}</h2>
      <button type="button" className="dm-button" onClick={() => { setState({ kind: "loading" }); setRevision(n => n + 1); }}>{t("workspace.fast.refresh")}</button>
    </div>
    <p className="dm-muted">{t(data?.chat?.sendEnabled ? "workspace.fast.chatConfigured" : "workspace.fast.readOnly")}</p>
    {state.kind !== "ready" ? <p role="status">{t(`workspace.fast.${state.kind}` as MessageKey)}</p> : null}
    {data ? <>
      <div className="dm-operation__metrics">
        {data.backends.map(b => <div className="dm-metric" key={b.id}>
          <span>{b.id}</span><strong>{b.total ?? "—"}</strong>
          <small>{b.available === true ? t("workspace.fast.available") : b.available === false ? t("workspace.fast.unavailable") : t("integration.unknownShort")}</small>
        </div>)}
      </div>
      <p className="dm-muted">{t("workspace.fast.limit", { shown: data.sessions.length, total: data.total ?? "—" })}</p>
      <label>{t("workspace.fast.backend")} <select value={filter} onChange={e => setFilter(e.target.value)}>
        <option value="all">{t("workspace.fast.all")}</option>
        {BACKENDS.map(id => <option key={id} value={id}>{id}</option>)}
      </select></label>
      {sessions.length ? <ul className="dm-entity-list">
        {sessions.map(s => <li key={s.backend + ":" + s.id}>
          <span>{s.backend === "codex" && data.chat?.historyEnabled === true && /^[A-Za-z0-9_-]{1,128}$/.test(s.id) ? <button type="button" className="dm-button" onClick={() => setThread(s.id)}>{s.title ?? s.id}</button> : s.title ?? s.id} <small className="dm-muted">{s.backend}</small></span>
          <span className="dm-muted">{s.active === true ? t("integration.active") : ""} {s.updatedAt ? formatTime(s.updatedAt) : "—"}</span>
        </li>)}
      </ul> : <p>{t("workspace.fast.noSessions")}</p>}
      {thread && data.chat?.historyEnabled ? <ThreadHistory key={thread} threadId={thread} sendEnabled={data.chat.sendEnabled} onClose={() => setThread(null)} /> : null}
    </> : null}
  </section>;
}

function ThreadHistory({ threadId, sendEnabled, onClose }: { threadId: string; sendEnabled: boolean; onClose: () => void }) {
  const { t } = useI18n();
  const [result, setResult] = useState<{ messages: { role: "user" | "assistant"; text: string }[]; truncated: boolean } | null>(null);
  const [status, setStatus] = useState<"loading" | "unavailable" | "unauthorized" | "ready">("loading");
  const [revision, setRevision] = useState(0);
  const refresh = () => { setResult(null); setStatus("loading"); setRevision(n => n + 1); };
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
        if (reply.status === 401 || reply.status === 403) { setStatus("unauthorized"); return; }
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
        if (!disposed) { setResult({ messages, truncated: data.truncated }); setStatus("ready"); }
      } catch { if (!disposed) setStatus("unavailable"); }
      finally { clearTimeout(timeout); }
    })();
    return () => { disposed = true; clearTimeout(timeout); controller.abort(); };
  }, [threadId, revision]);
  return <section aria-label={t("workspace.fast.history")}>
    <div className="dm-card-title-row"><h3>{t("workspace.fast.history")}</h3><button className="dm-button" type="button" disabled={status === "loading"} onClick={refresh}>{t("workspace.fast.refresh")}</button><button className="dm-button" type="button" onClick={onClose}>{t("workspace.fast.closeHistory")}</button></div>
    {status !== "ready" ? <p role="status">{t(`workspace.fast.${status}` as MessageKey)}</p> : null}
    {result?.truncated ? <p className="dm-muted">{t("workspace.fast.historyTruncated")}</p> : null}
    {result?.messages.map((m, i) => <div className="dm-card" key={i}><strong>{m.role === "user" ? t("workspace.fast.you") : "Codex"}</strong><pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{m.text}</pre></div>)}
    {sendEnabled ? <ChatComposer threadId={threadId} ready={status === "ready"} onAccepted={refresh} /> : null}
  </section>;
}

function ChatComposer({ threadId, ready, onAccepted }: { threadId: string; ready: boolean; onAccepted: () => void }) {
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
    try {
      const reply = await fetch(`${HOME_API_PREFIX}/workspaces/fast/chat/send`, {
        method: "POST", credentials: "same-origin", cache: "no-store", signal: controller.signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ version: 1, backend: "codex", action: "send-message", threadId, requestId, text: draft })
      });
      next = classifySendReply(reply.status, await reply.json(), requestId);
    } catch { /* Unknown delivery: never automatically resend. */ }
    finally { clearTimeout(timeout); }
    if (pending.current !== controller) return;
    pending.current = null;
    setOutcome(next);
    if (next === "accepted") { setDraft(""); onAccepted(); }
    if (next === "unknown") setUncertainId(requestId);
    if (next !== "accepted") onAccepted(); // Revalidate the history/session after any failure, too.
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
