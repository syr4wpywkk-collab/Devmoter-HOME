export interface SessionSummary { id: string; title: string | null; createdAt: number | null; updatedAt: number | null; messageCount: number | null; model: string | null; parentId: string | null }
export interface ChatMessage { id: string; role: 'user' | 'assistant' | 'system' | 'tool'; content: string; createdAt: number | null; toolName?: string | null }
export interface ModelChoice { provider: string; providerLabel: string; model: string; external: boolean; reasoning: boolean; contextWindow: number | null; inputPrice: number | null; outputPrice: number | null }
export interface ModelInventory { current: { provider: string | null; model: string | null }; models: ModelChoice[] }
export interface Capabilities { sessions: boolean; fork: boolean; runs: boolean; stop: boolean; approvals: boolean; modelSelection: boolean; reasoningOptions: boolean; attachments: boolean; jobs: boolean; skills: boolean }
export interface Status {
  version: string;
  engine: { engine: 'hermes' | 'mock'; reachable: boolean; authenticated: boolean; version: string | null; detail: string | null; capabilities: Capabilities };
  security: { configured: boolean; available: boolean; detail: string | null };
  activeRuns: number;
  settings: Settings;
  telemetry: false;
  homeUrl: string | null;
}
export interface Settings { allowExternalAi: boolean; defaultMode: ModeId }
export type ModeId = 'chat' | 'ask' | 'plan' | 'research' | 'review' | 'agent' | 'work' | 'automation' | 'decide';
export interface Mode { id: ModeId; maxRisk: string; allowNetwork: boolean; allowWrite: boolean; approvalChoices: string[]; maxDurationSec: number; maxTotalTokens: number; available: boolean; unavailableReason?: string }
export interface ToolPolicy { name: string; risk: 'low' | 'medium' | 'high' | 'critical'; sideEffects: boolean; network: boolean; fileAccess: string; privileged: boolean; known: boolean }
export interface ToolsResponse { toolsets: { name: string; description: string | null; enabled: boolean | null; tools: ToolPolicy[] }[]; productAdapters: { id: string; product: string; status: string; risk: string }[] }
export interface NamedItem { name: string; description: string | null; enabled: boolean | null }
export interface AuditEntry { at: number; kind: string; runId?: string; tool?: string; mode?: string; decision?: 'allow' | 'deny'; reason?: string }
export interface RunView { runId: string; sessionId: string; mode: ModeId; status: string; startedAt: number; endedAt: number | null; inputTokens: number; outputTokens: number; pendingApprovals: number; pendingClarifications: number }
export interface ProjectItem { id: string; name: string; workspacePath: string; archived: boolean; createdAt: string }
export interface MemoryItem { id: string; text: string; scope: 'agent' | 'project'; projectId: string | null; createdAt: string; updatedAt: string }
export interface McpServerItem { id: string; name: string; url: string; enabled: boolean; envKeys: string[]; createdAt: string }
export type AgentRole = 'assistant' | 'coder' | 'reviewer' | 'researcher' | 'planner';
export type MemoryScope = 'none' | 'agent' | 'project';
export interface AgentProfile { id: string; name: string; role: AgentRole; mode: ModeId; model: string | null; projectId: string | null; memoryScope: MemoryScope; enabled: boolean; createdAt: string }

export type AgentEvent =
  | { type: 'run.started'; runId: string; sessionId: string | null }
  | { type: 'message.delta'; delta: string }
  | { type: 'message.interim'; text: string }
  | { type: 'reasoning.summary'; text: string }
  | { type: 'tool.started'; toolCallId: string; tool: string; preview?: string }
  | { type: 'tool.progress'; toolCallId: string; tool: string; text: string }
  | { type: 'tool.completed'; toolCallId: string; tool: string; ok: boolean; durationMs?: number }
  | { type: 'subagent.start'; id: string; goal: string }
  | { type: 'subagent.complete'; id: string; ok: boolean; summary?: string }
  | { type: 'approval.request'; requestId: string; generation: number | null; tool: string; description: string; command?: string; choices: string[] }
  | { type: 'approval.resolved'; requestId: string; choice: string; by: 'user' | 'policy' }
  | { type: 'clarification.request'; requestId: string; generation: number | null; question: string; choices: string[]; multiSelect?: boolean }
  | { type: 'clarification.resolved'; requestId: string; answer?: string; by: 'user' | 'engine' }
  | { type: 'run.steered'; accepted: boolean }
  | { type: 'replay.truncated'; oldestRetainedSeq: number; requestedSeq?: number }
  | { type: 'usage'; inputTokens: number; outputTokens: number; contextTokens?: number; contextLimit?: number }
  | { type: 'policy.violation'; code: string; message: string }
  | { type: 'run.completed'; output?: string }
  | { type: 'run.failed'; error: string }
  | { type: 'run.cancelled'; reason?: string };

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Fired when the control plane no longer knows this browser (e.g. after a restart). */
export const UNAUTHORIZED_EVENT = 'devmoter:unauthorized';

export function isHomeMounted(): boolean { return location.pathname.startsWith('/apps/agent/'); }
function apiPath(path: string): string {
  return isHomeMounted() ? '/api/home/v1/workspaces/agent' + path.slice('/api'.length) : path;
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(apiPath(path), {
    ...init,
    credentials: 'same-origin',
    headers: init.body ? { 'Content-Type': 'application/json' } : undefined,
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = (body as { error?: { code?: string; message?: string } }).error;
    if (res.status === 401 && !path.startsWith('/api/auth/')) window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
    throw new ApiError(res.status, err?.code ?? 'error', err?.message ?? `HTTP ${res.status}`);
  }
  return body as T;
}

const post = <T>(path: string, body: unknown = {}) => call<T>(path, { method: 'POST', body: JSON.stringify(body) });

export const api = {
  authStatus: () => call<{ authenticated: boolean }>('/api/auth/status'),
  login: (token: string) => post<{ authenticated: boolean }>('/api/auth/login', { token }),
  logout: async () => {
    const result = await post<{ ok?: boolean }>('/api/auth/logout');
    if (isHomeMounted() && result.ok === true) location.assign('/');
    return result;
  },
  status: () => call<Status>('/api/status'),
  modes: () => call<{ data: Mode[] }>('/api/modes').then((r) => r.data),
  sessions: (q?: string) => call<{ data: SessionSummary[] }>(`/api/sessions${q ? `?q=${encodeURIComponent(q)}` : ''}`).then((r) => r.data),
  createSession: (title?: string) => post<SessionSummary>('/api/sessions', title ? { title } : {}),
  messages: (id: string) => call<{ data: ChatMessage[] }>(`/api/sessions/${encodeURIComponent(id)}/messages`).then((r) => r.data),
  rename: (id: string, title: string) => call(`/api/sessions/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ title }) }),
  remove: (id: string) => call(`/api/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  fork: (id: string) => post<SessionSummary>(`/api/sessions/${encodeURIComponent(id)}/fork`),
  startRun: (body: { sessionId: string; input: string; mode: ModeId; model?: string; provider?: string; reasoningEffort?: string; idempotencyKey?: string }) => post<RunView>('/api/runs', body),
  runs: () => call<{ data: RunView[] }>('/api/runs').then((r) => r.data),
  stop: (runId: string) => post(`/api/runs/${encodeURIComponent(runId)}/stop`),
  approve: (runId: string, requestId: string, choice: string) => post(`/api/runs/${encodeURIComponent(runId)}/approval`, { requestId, choice }),
  clarify: (runId: string, requestId: string, answer: string) => post(`/api/runs/${encodeURIComponent(runId)}/clarify`, { requestId, answer }),
  steer: (runId: string, input: string) => post(`/api/runs/${encodeURIComponent(runId)}/steer`, { input }),
  models: () => call<ModelInventory>('/api/models'),
  tools: () => call<ToolsResponse>('/api/tools'),
  skills: () => call<{ data: NamedItem[] }>('/api/skills').then((r) => r.data),
  jobs: () => call<{ data: NamedItem[] }>('/api/jobs').then((r) => r.data),
  activity: () => call<{ data: AuditEntry[] }>('/api/activity').then((r) => r.data),
  settings: () => call<Settings>('/api/settings'),
  saveSettings: (patch: Partial<Settings>) => call<Settings>('/api/settings', { method: 'PUT', body: JSON.stringify(patch) }),
  projects: () => call<{ data: ProjectItem[] }>('/api/projects').then((r) => r.data),
  createProject: (body: { name: string; workspacePath: string }) => post<ProjectItem>('/api/projects', body),
  removeProject: (id: string) => call<{ ok: boolean }>(`/api/projects/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  memories: () => call<{ data: MemoryItem[] }>('/api/memories').then((r) => r.data),
  createMemory: (body: { text: string; scope: 'agent' | 'project'; projectId?: string | null }) => post<MemoryItem>('/api/memories', body),
  removeMemory: (id: string) => call<{ ok: boolean }>(`/api/memories/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  mcpServers: () => call<{ data: McpServerItem[] }>('/api/mcp').then((r) => r.data),
  createMcpServer: (body: { name: string; url: string; envKeys?: string[] }) => post<McpServerItem>('/api/mcp', body),
  setMcpEnabled: (id: string, enabled: boolean) => call<McpServerItem>(`/api/mcp/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ enabled }) }),
  removeMcpServer: (id: string) => call<{ ok: boolean }>(`/api/mcp/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  agents: () => call<{ data: AgentProfile[] }>('/api/agents').then((r) => r.data),
  createAgent: (body: { name: string; role: AgentRole; mode: ModeId; projectId?: string | null; memoryScope?: MemoryScope }) => post<AgentProfile>('/api/agents', body),
  setAgentEnabled: (id: string, enabled: boolean) => call<AgentProfile>(`/api/agents/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ enabled }) }),
  removeAgent: (id: string) => call<{ ok: boolean }>(`/api/agents/${encodeURIComponent(id)}`, { method: 'DELETE' }),
};

/** Subscribe to a run's events; EventSource reconnects and resumes from the last id by itself. */
export function subscribeRun(runId: string, onEvent: (e: AgentEvent) => void, onEnd: () => void): () => void {
  const es = new EventSource(apiPath(`/api/runs/${encodeURIComponent(runId)}/events`), { withCredentials: true });
  let finished = false;
  es.onmessage = (msg) => {
    const event = JSON.parse(msg.data) as AgentEvent;
    onEvent(event);
    if (event.type === 'run.completed' || event.type === 'run.failed' || event.type === 'run.cancelled') {
      finished = true;
      es.close();
      onEnd();
    }
  };
  es.onerror = () => {
    if (es.readyState === EventSource.CLOSED && !finished) onEnd();
  };
  return () => es.close();
}
