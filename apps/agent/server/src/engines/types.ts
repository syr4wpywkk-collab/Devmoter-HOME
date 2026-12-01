import type { AgentEvent } from '../events.ts';

/** One engine event plus the engine's resume cursor for it. */
export interface EngineFrame {
  id: string | null;
  event: AgentEvent;
  /** Set only by the authenticated engine for frames replayed at stream attachment. */
  replayed?: boolean;
}

export interface SessionSummary {
  id: string;
  title: string | null;
  createdAt: number | null;
  updatedAt: number | null;
  messageCount: number | null;
  model: string | null;
  parentId: string | null;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
  createdAt: number | null;
  toolName?: string | null;
}

export interface ModelChoice {
  provider: string;
  providerLabel: string;
  model: string;
  /** True when using it sends prompts to a remote AI provider. */
  external: boolean;
  reasoning: boolean;
  contextWindow: number | null;
  /** USD per 1M tokens, when Hermes reports pricing. */
  inputPrice: number | null;
  outputPrice: number | null;
}

export interface ModelInventory {
  current: { provider: string | null; model: string | null };
  models: ModelChoice[];
}

export interface EngineCapabilities {
  sessions: boolean;
  fork: boolean;
  runs: boolean;
  stop: boolean;
  approvals: boolean;
  modelSelection: boolean;
  reasoningOptions: boolean;
  attachments: boolean;
  jobs: boolean;
  skills: boolean;
}

export interface EngineStatus {
  engine: 'hermes' | 'mock';
  reachable: boolean;
  authenticated: boolean;
  version: string | null;
  detail: string | null;
  capabilities: EngineCapabilities;
}

export interface StartRunInput {
  sessionId: string;
  input: string;
  instructions: string;
  model?: string;
  provider?: string;
  reasoningEffort?: 'low' | 'medium' | 'high';
  /** Visible ASCII key forwarded to Hermes' native run idempotency store. */
  idempotencyKey?: string;
}

export interface EngineRunStatus {
  status: 'queued' | 'running' | 'stopping' | 'waiting_for_approval' | 'completed' | 'failed' | 'cancelled' | 'unknown';
  output?: string;
  error?: string;
  lastEvent?: string;
}

export interface NamedItem {
  name: string;
  description: string | null;
  enabled: boolean | null;
  tools?: string[];
}

/** The execution engine behind DevMoter Agent. Hermes is the only real one today. */
export interface Engine {
  readonly id: 'hermes' | 'mock';
  status(): Promise<EngineStatus>;
  listSessions(query?: string): Promise<SessionSummary[]>;
  createSession(title?: string): Promise<SessionSummary>;
  getMessages(sessionId: string): Promise<ChatMessage[]>;
  renameSession(sessionId: string, title: string): Promise<void>;
  deleteSession(sessionId: string): Promise<void>;
  forkSession(sessionId: string): Promise<SessionSummary>;
  startRun(input: StartRunInput): Promise<{ runId: string }>;
  streamRun(runId: string, signal: AbortSignal, lastEventId?: string | null): AsyncIterable<EngineFrame>;
  stopRun(runId: string): Promise<void>;
  getRun(runId: string): Promise<EngineRunStatus>;
  steerRun(runId: string, input: string): Promise<void>;
  respondApproval(runId: string, requestId: string, generation: number | null, choice: string): Promise<void>;
  respondClarification(runId: string, requestId: string, generation: number | null, answer: string): Promise<void>;
  listModels(): Promise<ModelInventory>;
  listSkills(): Promise<NamedItem[]>;
  listToolsets(): Promise<NamedItem[]>;
  listJobs(): Promise<NamedItem[]>;
}

export class EngineError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
