import { randomUUID } from 'node:crypto';
import type { AgentEvent } from '../events.ts';
import { EngineError, type ChatMessage, type Engine, type EngineFrame, type EngineRunStatus, type EngineStatus, type ModelInventory, type NamedItem, type SessionSummary, type StartRunInput } from './types.ts';

interface MockRun {
  sessionId: string;
  queue: AgentEvent[];
  wake: (() => void) | null;
  done: boolean;
  approval: string | null;
  clarification: string | null;
  model: string;
  timers: NodeJS.Timeout[];
}

/** In-memory demo engine for UI development and tests without Hermes. Labeled as mock in the UI. */
export class MockEngine implements Engine {
  readonly id = 'mock' as const;
  private readonly sessions = new Map<string, SessionSummary>();
  private readonly messages = new Map<string, ChatMessage[]>();
  private readonly runs = new Map<string, MockRun>();
  private readonly tick: number;

  constructor(tickMs = 40) {
    this.tick = tickMs;
  }

  async status(): Promise<EngineStatus> {
    return {
      engine: 'mock', reachable: true, authenticated: true, version: 'mock', detail: 'Demo engine: no model is called',
      capabilities: { sessions: true, fork: true, runs: true, stop: true, approvals: true, modelSelection: true, reasoningOptions: false, attachments: false, jobs: false, skills: false },
    };
  }

  async listSessions(query?: string): Promise<SessionSummary[]> {
    const q = query?.toLowerCase();
    return [...this.sessions.values()]
      .filter((s) => !q || (s.title ?? '').toLowerCase().includes(q))
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  }

  async createSession(title?: string, parentId: string | null = null): Promise<SessionSummary> {
    const now = Date.now();
    const s: SessionSummary = { id: `mock_${randomUUID().slice(0, 8)}`, title: title ?? null, createdAt: now, updatedAt: now, messageCount: 0, model: null, parentId };
    this.sessions.set(s.id, s);
    this.messages.set(s.id, []);
    return s;
  }

  async getMessages(sessionId: string): Promise<ChatMessage[]> {
    return [...this.requireSession(sessionId)];
  }

  async renameSession(sessionId: string, title: string): Promise<void> {
    this.requireSession(sessionId);
    this.sessions.get(sessionId)!.title = title;
  }

  async deleteSession(sessionId: string): Promise<void> {
    this.requireSession(sessionId);
    this.sessions.delete(sessionId);
    this.messages.delete(sessionId);
  }

  async forkSession(sessionId: string): Promise<SessionSummary> {
    const source = this.sessions.get(sessionId);
    const msgs = this.requireSession(sessionId);
    const fork = await this.createSession(`${source?.title ?? 'Session'} (fork)`, sessionId);
    this.messages.set(fork.id, msgs.map((m) => ({ ...m })));
    fork.messageCount = msgs.length;
    return fork;
  }

  async startRun(input: StartRunInput): Promise<{ runId: string }> {
    const msgs = this.requireSession(input.sessionId);
    const session = this.sessions.get(input.sessionId)!;
    msgs.push({ id: randomUUID(), role: 'user', content: input.input, createdAt: Date.now() });
    session.title ??= input.input.slice(0, 48);
    session.updatedAt = Date.now();
    const runId = `mockrun_${randomUUID().slice(0, 8)}`;
    const run: MockRun = { sessionId: input.sessionId, queue: [], wake: null, done: false, approval: null, clarification: null, model: input.model ?? 'mock-local', timers: [] };
    this.runs.set(runId, run);
    this.script(runId, run, input.input);
    return { runId };
  }

  private script(runId: string, run: MockRun, text: string): void {
    const steps: AgentEvent[] = [];
    if (text.includes('RUNTOOL')) {
      steps.push({ type: 'tool.started', toolCallId: 'call_1', tool: 'terminal', preview: 'rm -rf /tmp/devmoter-mock-target' });
      steps.push({ type: 'approval.request', requestId: 'appr_1', generation: 1, tool: 'terminal', description: 'delete in root path', command: 'rm -rf /tmp/devmoter-mock-target', choices: ['once', 'session', 'always', 'deny'] });
      run.approval = 'appr_1';
    } else if (text.includes('CLARIFY')) {
      steps.push({ type: 'clarification.request', requestId: 'clar_1', generation: 1, question: 'Which mock target?', choices: ['alpha', 'beta'] });
      run.clarification = 'clar_1';
    } else if (text.includes('READTOOL')) {
      steps.push({ type: 'tool.started', toolCallId: 'call_2', tool: 'read_file', preview: 'README.md' });
      steps.push({ type: 'tool.completed', toolCallId: 'call_2', tool: 'read_file', ok: true, durationMs: 12 });
      steps.push(...this.reply(run, 'Read the file.', 1));
    } else {
      steps.push(...this.reply(run, `Hello from ${run.model}. This is the mock engine.\n\n$E=mc^2$\n\n\`\`\`ts\nconst ok = true;\n\`\`\``, text.includes('SLOW') ? 60 : 1));
    }
    this.schedule(runId, run, steps, text.includes('SLOW') ? 250 : this.tick);
  }

  private reply(run: MockRun, text: string, repeat: number): AgentEvent[] {
    const body = repeat > 1 ? `${text} ${Array.from({ length: repeat }, (_, i) => `word${i}`).join(' ')}` : text;
    const out: AgentEvent[] = body.split(/(?<= )/).map((delta) => ({ type: 'message.delta', delta }));
    out.push({ type: 'usage', inputTokens: 120, outputTokens: body.length >> 2 });
    out.push({ type: 'run.completed', output: body });
    void run;
    return out;
  }

  private schedule(runId: string, run: MockRun, steps: AgentEvent[], every: number): void {
    steps.forEach((e, i) => {
      run.timers.push(setTimeout(() => this.push(runId, e), every * (i + 1)));
    });
  }

  private push(runId: string, event: AgentEvent): void {
    const run = this.runs.get(runId);
    if (!run || run.done) return;
    if (event.type === 'run.completed' && event.output) {
      this.messages.get(run.sessionId)?.push({ id: randomUUID(), role: 'assistant', content: event.output, createdAt: Date.now() });
      const s = this.sessions.get(run.sessionId);
      if (s) s.messageCount = this.messages.get(run.sessionId)?.length ?? 0;
    }
    if (event.type === 'run.completed' || event.type === 'run.failed' || event.type === 'run.cancelled') {
      run.done = true;
      run.timers.forEach(clearTimeout);
    }
    run.queue.push(event);
    run.wake?.();
  }

  async *streamRun(runId: string, signal: AbortSignal): AsyncIterable<EngineFrame> {
    const run = this.runs.get(runId);
    if (!run) throw new EngineError(404, 'run_not_found', 'Run not found');
    let i = 0;
    while (!signal.aborted) {
      if (i < run.queue.length) {
        const event = run.queue[i];
        i += 1;
        yield { id: String(i), event };
        if (event.type === 'run.completed' || event.type === 'run.failed' || event.type === 'run.cancelled') return;
        continue;
      }
      await new Promise<void>((resolve) => {
        run.wake = resolve;
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
      run.wake = null;
    }
  }

  async stopRun(runId: string): Promise<void> {
    const run = this.runs.get(runId);
    if (!run) throw new EngineError(404, 'run_not_found', 'Run not found');
    run.timers.forEach(clearTimeout);
    this.push(runId, { type: 'run.cancelled', reason: 'interrupted' });
  }

  async getRun(runId: string): Promise<EngineRunStatus> {
    const run = this.runs.get(runId);
    if (!run) throw new EngineError(404, 'run_not_found', 'Run not found');
    if (run.done) {
      const terminal = run.queue.at(-1);
      if (terminal?.type === 'run.completed') return { status: 'completed', output: terminal.output };
      if (terminal?.type === 'run.failed') return { status: 'failed', error: terminal.error };
      return { status: 'cancelled' };
    }
    if (run.approval || run.clarification) return { status: 'waiting_for_approval' };
    return { status: 'running' };
  }

  async steerRun(runId: string, input: string): Promise<void> {
    const run = this.runs.get(runId);
    if (!run || run.done) throw new EngineError(409, 'run_not_accepting_steer', 'Run is not active');
    if (!input.trim()) throw new EngineError(400, 'invalid_steer_input', 'Steer input is empty');
    this.push(runId, { type: 'run.steered', accepted: true });
  }

  async respondClarification(runId: string, requestId: string, _generation: number | null, answer: string): Promise<void> {
    const run = this.runs.get(runId);
    if (!run || run.clarification !== requestId) throw new EngineError(409, 'clarification_not_active', 'No such clarification');
    run.clarification = null;
    this.schedule(runId, run, [
      { type: 'clarification.resolved', requestId, answer, by: 'user' },
      ...this.reply(run, `Using ${answer}.`, 1),
    ], this.tick);
  }

  async respondApproval(runId: string, requestId: string, _generation: number | null, choice: string): Promise<void> {
    const run = this.runs.get(runId);
    if (!run || run.approval !== requestId) throw new EngineError(409, 'approval_not_active', 'No such approval');
    run.approval = null;
    const ok = choice !== 'deny';
    this.schedule(runId, run, [
      { type: 'approval.resolved', requestId, choice, by: 'user' },
      { type: 'tool.completed', toolCallId: 'call_1', tool: 'terminal', ok, durationMs: 5 },
      ...this.reply(run, ok ? 'Command ran.' : 'Command was denied, nothing changed.', 1),
    ], this.tick);
  }

  async listModels(): Promise<ModelInventory> {
    return {
      current: { provider: 'mock', model: 'mock-local' },
      models: [
        { provider: 'mock', providerLabel: 'Mock (local)', model: 'mock-local', external: false, reasoning: false, contextWindow: 131072, inputPrice: 0, outputPrice: 0 },
        { provider: 'mock-cloud', providerLabel: 'Mock (external)', model: 'mock-cloud', external: true, reasoning: true, contextWindow: 200000, inputPrice: 3, outputPrice: 15 },
      ],
    };
  }

  async listSkills(): Promise<NamedItem[]> {
    return [];
  }

  async listToolsets(): Promise<NamedItem[]> {
    return [
      { name: 'file', description: 'read_file, write_file, patch, search_files', enabled: true, tools: ['read_file', 'write_file', 'patch', 'search_files'] },
      { name: 'terminal', description: 'terminal, process', enabled: true, tools: ['terminal', 'process'] },
    ];
  }

  async listJobs(): Promise<NamedItem[]> {
    return [];
  }

  private requireSession(sessionId: string): ChatMessage[] {
    const msgs = this.messages.get(sessionId);
    if (!msgs) throw new EngineError(404, 'session_not_found', 'Session not found');
    return msgs;
  }
}
