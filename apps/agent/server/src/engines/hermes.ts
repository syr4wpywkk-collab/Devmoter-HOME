import type { AgentEvent } from '../events.ts';
import { parseSse } from './sse.ts';
import {
  EngineError,
  type ChatMessage,
  type EngineFrame,
  type Engine,
  type EngineRunStatus,
  type EngineStatus,
  type ModelChoice,
  type ModelInventory,
  type NamedItem,
  type SessionSummary,
  type StartRunInput,
} from './types.ts';

type Json = Record<string, unknown>;

const LOCAL_HOSTS = /^(localhost|127\.\d+\.\d+\.\d+|\[?::1\]?|0\.0\.0\.0)$/;

const str = (v: unknown): string | null => (typeof v === 'string' && v.length ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const toMs = (v: unknown): number | null => (num(v) === null ? null : Math.round((v as number) * 1000));

function toSession(raw: Json): SessionSummary {
  return {
    id: String(raw.id),
    title: str(raw.title) ?? str(raw.preview),
    createdAt: toMs(raw.started_at),
    updatedAt: toMs(raw.last_active) ?? toMs(raw.started_at),
    messageCount: num(raw.message_count),
    model: str(raw.model),
    parentId: str(raw.parent_session_id),
  };
}

const ROLES = new Set(['user', 'assistant', 'system', 'tool']);

function toMessage(raw: Json): ChatMessage | null {
  const role = String(raw.role);
  if (!ROLES.has(role)) return null;
  const content = typeof raw.content === 'string' ? raw.content : raw.content == null ? '' : JSON.stringify(raw.content);
  if (role === 'assistant' && !content && raw.tool_calls) return null;
  return {
    id: String(raw.id),
    role: role as ChatMessage['role'],
    content,
    createdAt: toMs(raw.timestamp),
    toolName: str(raw.tool_name),
  };
}

/** Translate one Hermes `/v1/runs/{id}/events` payload into the DevMoter event vocabulary. */
export function normalizeHermesEvent(raw: Json): AgentEvent | null {
  const name = String(raw.event ?? '');
  const toolCallId = str(raw.tool_call_id) ?? `${raw.tool ?? 'tool'}-${raw.seq ?? ''}`;
  const table: Record<string, () => AgentEvent | null> = {
    'run.started': () => ({ type: 'run.started', runId: String(raw.run_id), sessionId: str(raw.session_id) }),
    'message.delta': () => (str(raw.delta) ? { type: 'message.delta', delta: raw.delta as string } : null),
    'message.interim': () => ({ type: 'message.interim', text: String(raw.text ?? raw.content ?? '') }),
    'reasoning.available': () => (str(raw.text) ? { type: 'reasoning.summary', text: raw.text as string } : null),
    'tool.started': () => ({
      type: 'tool.started',
      toolCallId,
      tool: String(raw.tool ?? raw.tool_name ?? 'tool'),
      preview: str(raw.preview) ?? undefined,
    }),
    'tool.progress': () => ({
      type: 'tool.progress',
      toolCallId,
      tool: String(raw.tool ?? raw.tool_name ?? 'tool'),
      text: String(raw.delta ?? raw.preview ?? ''),
    }),
    'tool.completed': () => ({
      type: 'tool.completed',
      toolCallId,
      tool: String(raw.tool ?? 'tool'),
      ok: raw.error !== true,
      durationMs: num(raw.duration) === null ? undefined : Math.round((raw.duration as number) * 1000),
    }),
    'tool.failed': () => ({ type: 'tool.completed', toolCallId, tool: String(raw.tool ?? 'tool'), ok: false }),
    'subagent.start': () => ({
      type: 'subagent.start',
      id: String(raw.subagent_id ?? raw.delegation_id ?? raw.seq),
      goal: String(raw.goal ?? ''),
    }),
    'subagent.complete': () => ({
      type: 'subagent.complete',
      id: String(raw.subagent_id ?? raw.delegation_id ?? raw.seq),
      ok: raw.status !== 'failed' && raw.status !== 'error',
      summary: str(raw.summary) ?? undefined,
    }),
    'approval.request': () => ({
      type: 'approval.request',
      requestId: String(raw.prompt_id ?? raw.request_id ?? ''),
      generation: num(raw.execution_generation),
      tool: String(raw.tool ?? raw.kind ?? 'approval'),
      description: String(raw.description ?? ''),
      command: str(raw.command) ?? undefined,
      choices: Array.isArray(raw.choices) ? raw.choices.map(String) : ['once', 'deny'],
    }),
    'approval.settled': () => ({
      type: 'approval.resolved',
      requestId: String(raw.prompt_id ?? raw.request_id ?? ''),
      choice: String(raw.choice ?? 'settled'),
      by: 'user',
    }),
    'clarify.request': () => ({
      type: 'clarification.request',
      requestId: String(raw.prompt_id ?? raw.request_id ?? ''),
      generation: num(raw.execution_generation),
      question: String(raw.question ?? raw.description ?? ''),
      choices: Array.isArray(raw.choices) ? raw.choices.map(String) : [],
      multiSelect: raw.multi_select === true,
    }),
    'clarify.settled': () => ({
      type: 'clarification.resolved',
      requestId: String(raw.prompt_id ?? raw.request_id ?? ''),
      answer: str(raw.answer) ?? undefined,
      by: 'engine',
    }),
    'run.steered': () => ({ type: 'run.steered', accepted: raw.accepted === true }),
    'devmoter.replay.complete': () => ({ type: 'replay.complete' }),
    'replay.truncated': () => ({
      type: 'replay.truncated',
      oldestRetainedSeq: num(raw.oldest_retained_seq) ?? 0,
      requestedSeq: num(raw.requested_seq) ?? undefined,
    }),
    'run.completed': () => ({ type: 'run.completed', output: str(raw.output) ?? undefined }),
    'run.failed': () => ({ type: 'run.failed', error: String(raw.error ?? 'Run failed') }),
    'run.cancelled': () => ({ type: 'run.cancelled', reason: str(raw.turn_exit_reason) ?? undefined }),
    'run.interrupted': () => ({ type: 'run.cancelled', reason: 'interrupted' }),
  };
  return table[name]?.() ?? null;
}

export function usageFrom(raw: Json): AgentEvent | null {
  const usage = raw.usage as Json | undefined;
  if (!usage || num(usage.input_tokens) === null) return null;
  return { type: 'usage', inputTokens: usage.input_tokens as number, outputTokens: num(usage.output_tokens) ?? 0 };
}

const SEARCH_PAGES = 10;

export class HermesEngine implements Engine {
  readonly id = 'hermes' as const;
  private readonly baseUrl: string;
  private readonly key: string;
  private readonly fetchImpl: typeof fetch;

  constructor(baseUrl: string, key: string, fetchImpl: typeof fetch = fetch) {
    this.baseUrl = baseUrl;
    this.key = key;
    this.fetchImpl = fetchImpl;
  }

  private async request(path: string, init: RequestInit = {}, timeoutMs = 15_000): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.key) headers.set('Authorization', `Bearer ${this.key}`);
    if (init.body) headers.set('Content-Type', 'application/json');
    let res: Response;
    try {
      res = await this.fetchImpl(this.baseUrl + path, {
        ...init,
        headers,
        signal: init.signal ?? AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new EngineError(503, 'engine_unreachable', 'Hermes API server is not reachable');
    }
    if (!res.ok) {
      let message = `Hermes returned HTTP ${res.status}`;
      let code = 'engine_error';
      try {
        const body = (await res.json()) as { error?: { message?: string; code?: string } };
        message = body.error?.message ?? message;
        code = body.error?.code ?? code;
      } catch {
        /* non-JSON error body */
      }
      throw new EngineError(res.status === 401 || res.status === 403 ? 502 : res.status, code, message);
    }
    return res;
  }

  private async json<T = Json>(path: string, init?: RequestInit): Promise<T> {
    return (await (await this.request(path, init)).json()) as T;
  }

  async status(): Promise<EngineStatus> {
    const none = {
      sessions: false, fork: false, runs: false, stop: false, approvals: false,
      modelSelection: false, reasoningOptions: false, attachments: false, jobs: false, skills: false,
    };
    const base: EngineStatus = { engine: 'hermes', reachable: false, authenticated: false, version: null, detail: null, capabilities: none };
    try {
      const health = await this.json<Json>('/health');
      base.reachable = true;
      base.version = str(health.version);
    } catch (err) {
      return { ...base, detail: (err as Error).message };
    }
    try {
      const caps = await this.json<{ features?: Json }>('/v1/capabilities');
      const f = caps.features ?? {};
      base.authenticated = true;
      base.capabilities = {
        sessions: f.session_resources === true,
        fork: f.session_fork === true,
        runs: f.run_submission === true && f.run_events_sse === true,
        stop: f.run_stop === true,
        approvals: f.run_approval_response === true,
        modelSelection: f.model_options === true,
        reasoningOptions: f.model_options === true,
        attachments: false,
        jobs: f.jobs_admin === true,
        skills: f.skills_api === true,
      };
    } catch (err) {
      base.detail = (err as Error).message;
    }
    return base;
  }

  async listSessions(query?: string): Promise<SessionSummary[]> {
    // Hermes' `title` filter is exact-match only, so substring search pages through the list here.
    const page = 200;
    const pages = query ? SEARCH_PAGES : 1;
    const q = query?.toLowerCase();
    // Keyed by id: Hermes back-fills pinned sessions into every page.
    const found = new Map<string, SessionSummary>();
    for (let i = 0; i < pages; i++) {
      const body = await this.json<{ data?: Json[] }>(`/api/sessions?limit=${page}&offset=${i * page}`);
      const rows = (body.data ?? []).map(toSession);
      for (const s of rows) {
        if (!q || (s.title ?? '').toLowerCase().includes(q) || s.id.includes(q)) found.set(s.id, s);
      }
      if (rows.length < page) break;
    }
    return [...found.values()];
  }

  async createSession(title?: string): Promise<SessionSummary> {
    const body = await this.json<{ session: Json }>('/api/sessions', {
      method: 'POST',
      body: JSON.stringify(title ? { title } : {}),
    });
    return toSession(body.session);
  }

  async getMessages(sessionId: string): Promise<ChatMessage[]> {
    const body = await this.json<{ data?: Json[] }>(`/api/sessions/${encodeURIComponent(sessionId)}/messages?include_compacted=true&limit=500`);
    return (body.data ?? []).map(toMessage).filter((m): m is ChatMessage => m !== null);
  }

  async renameSession(sessionId: string, title: string): Promise<void> {
    await this.request(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: 'PATCH', body: JSON.stringify({ title }) });
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.request(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
  }

  async forkSession(sessionId: string): Promise<SessionSummary> {
    const body = await this.json<{ session: Json }>(`/api/sessions/${encodeURIComponent(sessionId)}/fork`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    return toSession(body.session);
  }

  async startRun(input: StartRunInput): Promise<{ runId: string }> {
    const payload: Json = { input: input.input, session_id: input.sessionId, instructions: input.instructions };
    if (input.model) payload.model = input.model;
    if (input.provider) payload.provider = input.provider;
    if (input.reasoningEffort) payload.model_options = { reasoning: { effort: input.reasoningEffort } };
    const headers = input.idempotencyKey ? { 'Idempotency-Key': input.idempotencyKey } : undefined;
    const body = await this.json<{ run_id: string }>('/v1/runs', { method: 'POST', headers, body: JSON.stringify(payload) });
    return { runId: body.run_id };
  }

  async *streamRun(runId: string, signal: AbortSignal, lastEventId?: string | null): AsyncIterable<EngineFrame> {
    const headers: Record<string, string> = { Accept: 'text/event-stream', 'X-Devmoter-Replay-Boundary': '1' };
    if (lastEventId) headers['Last-Event-ID'] = lastEventId;
    const res = await this.request(`/v1/runs/${encodeURIComponent(runId)}/events`, { signal, headers });
    if (!res.body) throw new EngineError(502, 'engine_stream', 'Hermes returned an empty event stream');
    for await (const msg of parseSse(res.body, signal)) {
      if (!msg.data) continue;
      let raw: Json;
      try {
        raw = JSON.parse(msg.data) as Json;
      } catch {
        continue;
      }
      const usage = raw.event === 'run.completed' || raw.event === 'run.failed' ? usageFrom(raw) : null;
      const replayed = raw.devmoter_replayed === true;
      if (usage) yield { id: null, event: usage, replayed };
      const event = normalizeHermesEvent(raw);
      if (event) yield { id: msg.id, event, replayed };
    }
  }

  async stopRun(runId: string): Promise<void> {
    await this.request(`/v1/runs/${encodeURIComponent(runId)}/stop`, { method: 'POST', body: JSON.stringify({}) });
  }

  async getRun(runId: string): Promise<EngineRunStatus> {
    const body = await this.json<Json>(`/v1/runs/${encodeURIComponent(runId)}`);
    return {
      status: String(body.status ?? 'unknown') as EngineRunStatus['status'],
      output: str(body.output) ?? str(body.final_response) ?? undefined,
      error: str(body.error) ?? undefined,
      lastEvent: str(body.last_event) ?? undefined,
    };
  }

  async steerRun(runId: string, input: string): Promise<void> {
    await this.request(`/v1/runs/${encodeURIComponent(runId)}/steer`, { method: 'POST', body: JSON.stringify({ input }) });
  }

  async respondApproval(runId: string, requestId: string, generation: number | null, choice: string): Promise<void> {
    const body: Json = { choice, request_id: requestId };
    if (generation !== null) body.execution_generation = generation;
    await this.request(`/v1/runs/${encodeURIComponent(runId)}/approval`, { method: 'POST', body: JSON.stringify(body) });
  }

  async respondClarification(runId: string, requestId: string, generation: number | null, answer: string): Promise<void> {
    const body: Json = { answer, request_id: requestId };
    if (generation !== null) body.execution_generation = generation;
    await this.request(`/v1/runs/${encodeURIComponent(runId)}/clarify`, { method: 'POST', body: JSON.stringify(body) });
  }

  async listModels(): Promise<ModelInventory> {
    const body = await this.json<{ providers?: Json[]; model?: string; provider?: string }>('/api/model/options');
    const models: ModelChoice[] = [];
    for (const p of body.providers ?? []) {
      if (p.authenticated !== true || !Array.isArray(p.models)) continue;
      const caps = (p.capabilities ?? {}) as Record<string, Json>;
      const external = !isLocalUrl(str(p.api_url));
      for (const m of p.models as unknown[]) {
        const model = String(m);
        models.push({
          provider: String(p.slug),
          providerLabel: String(p.name ?? p.slug),
          model,
          external,
          reasoning: caps[model]?.reasoning === true,
          contextWindow: null,
          inputPrice: null,
          outputPrice: null,
        });
      }
    }
    return { current: { provider: body.provider ?? null, model: body.model ?? null }, models };
  }

  async listSkills(): Promise<NamedItem[]> {
    const body = await this.json<{ data?: Json[]; skills?: Json[] }>('/v1/skills');
    return (body.data ?? body.skills ?? []).map((s) => ({
      name: String(s.name ?? s.id),
      description: str(s.description),
      enabled: typeof s.enabled === 'boolean' ? s.enabled : null,
    }));
  }

  async listToolsets(): Promise<NamedItem[]> {
    const body = await this.json<{ data?: Json[]; toolsets?: Json[] }>('/v1/toolsets');
    return (body.data ?? body.toolsets ?? []).map((s) => ({
      name: String(s.name ?? s.id),
      description: str(s.description),
      enabled: typeof s.enabled === 'boolean' ? s.enabled : null,
      tools: Array.isArray(s.tools) ? s.tools.map(String) : [],
    }));
  }

  async listJobs(): Promise<NamedItem[]> {
    const body = await this.json<{ data?: Json[]; jobs?: Json[] }>('/api/jobs');
    return (body.data ?? body.jobs ?? []).map((j) => ({
      name: String(j.name ?? j.id),
      description: str(j.schedule) ?? str(j.prompt),
      enabled: typeof j.enabled === 'boolean' ? j.enabled : null,
    }));
  }
}

function isLocalUrl(url: string | null): boolean {
  if (!url) return false;
  try {
    return LOCAL_HOSTS.test(new URL(url).hostname);
  } catch {
    return false;
  }
}
