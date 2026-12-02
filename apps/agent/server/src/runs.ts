import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AuditLog } from './audit.ts';
import { TERMINAL_EVENTS, type AgentEvent } from './events.ts';
import { EngineError, type Engine, type EngineFrame, type StartRunInput } from './engines/types.ts';
import { checkToolForMode, MODES, type ModePolicy } from './policy/modes.ts';
import type { SecurityAuthorizer } from './policy/security.ts';
import { classifyTool } from './policy/tools.ts';
import { redact } from './redact.ts';

export type RunStatus = 'running' | 'waiting_for_approval' | 'stopping' | 'completed' | 'failed' | 'cancelled';

export interface SequencedEvent {
  seq: number;
  event: AgentEvent;
}

interface PendingApproval {
  generation: number | null;
  tool: string;
  choices: string[];
}

interface PendingClarification {
  generation: number | null;
  question: string;
  choices: string[];
}

export interface RunRecord {
  runId: string;
  sessionId: string;
  mode: ModePolicy;
  status: RunStatus;
  startedAt: number;
  endedAt: number | null;
  events: SequencedEvent[];
  inputTokens: number;
  outputTokens: number;
  pending: Map<string, PendingApproval>;
  pendingClarifications: Map<string, PendingClarification>;
  currentTool: string | null;
}

interface StoredRun {
  runId: string;
  sessionId: string;
  mode: string;
  startedAt: number;
  delegated?: boolean;
}

interface LiveRun extends RunRecord {
  listeners: Set<(e: SequencedEvent) => void>;
  controller: AbortController;
  lastEventId: string | null;
  timer: NodeJS.Timeout | null;
  recovering: boolean;
  delegated?: boolean;
  continuation?: () => Promise<boolean>;
  authorizationTimer?: NodeJS.Timeout;
  authorizationRevoked?: boolean;
}

const EVENT_BUFFER_LIMIT = 5000;
const STREAM_RETRIES = 3;
const STOP_FALLBACK_MS = 10_000;

export class RunError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * Supervises engine runs: relays events to UI subscribers, and enforces the DevMoter
 * mode policy, Security Agent authorization, approval matching and run budgets.
 */
const FINISHED_RUNS_KEPT = 50;
const RUN_REGISTRY_VERSION = 1;

export class RunSupervisor {
  private readonly runs = new Map<string, LiveRun>();
  private readonly engine: Engine;
  private readonly security: SecurityAuthorizer;
  private readonly audit: AuditLog;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly registryFile: string | null;

  constructor(
    engine: Engine,
    security: SecurityAuthorizer,
    audit: AuditLog,
    sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
    dataDir: string | null = null,
  ) {
    this.engine = engine;
    this.security = security;
    this.audit = audit;
    this.sleep = sleep;
    this.registryFile = dataDir ? join(dataDir, 'runs.json') : null;
    this.restoreActive();
  }

  private closing = false;

  private armBudget(run: LiveRun): void {
    const remaining = run.mode.maxDurationSec * 1000 - (Date.now() - run.startedAt);
    run.timer = setTimeout(() => void this.violate(run, 'budget_duration', `Run exceeded ${run.mode.maxDurationSec}s`), Math.max(1, remaining));
    run.timer.unref?.();
  }

  private async continuationAllowed(run: LiveRun): Promise<boolean> {
    if (!run.delegated) return true;
    if (run.authorizationRevoked || !run.continuation) return false;
    try { return await run.continuation() && !run.authorizationRevoked; } catch { return false; }
  }

  private async revokeAuthorization(run: LiveRun): Promise<void> {
    if (isTerminal(run.status) || run.authorizationRevoked) return;
    run.authorizationRevoked = true;
    if (run.authorizationTimer) clearTimeout(run.authorizationTimer);
    run.continuation = undefined;
    run.pending.clear(); run.pendingClarifications.clear();
    this.emit(run, { type: 'policy.violation', code: 'home_authorization_revoked', message: 'HOME authorization ended' });
    await this.stop(run.runId, 'home_authorization_revoked');
  }

  private async requireContinuation(run: LiveRun): Promise<void> {
    if (isTerminal(run.status) || run.status === 'stopping') throw new RunError(409, 'run_not_active', 'Run is not active');
    if (!await this.continuationAllowed(run)) {
      void this.revokeAuthorization(run);
      throw new RunError(403, 'home_authorization_revoked', 'HOME authorization ended');
    }
    if (isTerminal(run.status) || run.authorizationRevoked) throw new RunError(403, 'home_authorization_revoked', 'Run authorization ended');
  }

  private armAuthorization(run: LiveRun): void {
    if (!run.delegated || isTerminal(run.status) || run.authorizationRevoked) return;
    run.authorizationTimer = setTimeout(async () => {
      if (isTerminal(run.status) || run.authorizationRevoked) return;
      if (!await this.continuationAllowed(run)) { await this.revokeAuthorization(run); return; }
      this.armAuthorization(run);
    }, 1000);
    run.authorizationTimer.unref?.();
  }

  /**
   * Re-adopt active runs after a control-plane restart. The registry stores ids
   * and mode only, never the prompt or output; Hermes remains the authoritative
   * execution store and is queried through the normal stream/status paths.
   */
  private restoreActive(): void {
    if (!this.registryFile || !existsSync(this.registryFile)) return;
    let stored: StoredRun[] = [];
    try {
      const raw = JSON.parse(readFileSync(this.registryFile, 'utf8')) as { version?: unknown; runs?: unknown };
      if (raw.version !== RUN_REGISTRY_VERSION || !Array.isArray(raw.runs)) return;
      stored = raw.runs.filter((r): r is StoredRun => {
        if (!r || typeof r !== 'object') return false;
        const row = r as Record<string, unknown>;
        return typeof row.runId === 'string' && row.runId.length <= 256
          && typeof row.sessionId === 'string' && row.sessionId.length <= 256
          && typeof row.mode === 'string' && typeof row.startedAt === 'number' && Number.isFinite(row.startedAt);
      });
    } catch {
      this.audit.record({ kind: 'run.registry_error', reason: 'unreadable' });
      return;
    }
    for (const row of stored) {
      const mode = MODES[row.mode as keyof typeof MODES];
      if (!mode?.available || this.runs.has(row.runId)) continue;
      const run: LiveRun = {
        runId: row.runId,
        sessionId: row.sessionId,
        mode,
        status: 'running',
        startedAt: row.startedAt,
        endedAt: null,
        events: [],
        inputTokens: 0,
        outputTokens: 0,
        pending: new Map(),
        pendingClarifications: new Map(),
        currentTool: null,
        listeners: new Set(),
        controller: new AbortController(),
        lastEventId: null,
        timer: null,
        recovering: row.delegated !== true,
        delegated: row.delegated === true,
      };
      this.armBudget(run);
      this.runs.set(run.runId, run);
      this.audit.record({ kind: 'run.recovered', runId: run.runId, sessionId: run.sessionId, mode: mode.id });
      this.emit(run, { type: 'run.started', runId: run.runId, sessionId: run.sessionId });
      // No credentials are persisted. A delegated run recovered after restart
      // cannot prove its original authorization, so request engine cancellation.
      if (run.delegated) void this.revokeAuthorization(run);
      void this.pump(run);
    }
  }

  private persistActive(): void {
    if (!this.registryFile) return;
    const rows: StoredRun[] = this.active().map((r) => ({ runId: r.runId, sessionId: r.sessionId, mode: r.mode.id, startedAt: r.startedAt, ...(this.runs.get(r.runId)?.delegated ? { delegated: true } : {}) }));
    const tmp = `${this.registryFile}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify({ version: RUN_REGISTRY_VERSION, runs: rows }, null, 2) + '\n', { mode: 0o600 });
      renameSync(tmp, this.registryFile);
      chmodSync(this.registryFile, 0o600);
    } catch {
      this.audit.record({ kind: 'run.registry_error', reason: 'unwritable' });
    }
  }

  /** Refuses new runs and stops every active one. */
  async shutdown(): Promise<void> {
    this.closing = true;
    await Promise.allSettled(this.active().map((r) => this.stop(r.runId, 'shutdown')));
  }

  async start(input: Omit<StartRunInput, 'instructions'>, mode: ModePolicy, continuation?: () => Promise<boolean>): Promise<RunRecord> {
    if (this.closing) throw new RunError(503, 'shutting_down', 'DevMoter Agent is shutting down');
    if (!mode.available) throw new RunError(409, 'mode_unavailable', mode.unavailableReason ?? 'Mode is not available');
    // Fail closed: starting agent work must be auditable.
    if (!this.audit.isAvailable()) throw new RunError(503, 'audit_unavailable', 'Audit log is unavailable; runs are blocked until it recovers');
    for (const r of this.runs.values()) {
      if (r.sessionId === input.sessionId && !isTerminal(r.status)) {
        throw new RunError(409, 'session_busy', 'This session already has an active run');
      }
    }
    if (continuation && !await continuation().catch(() => false)) throw new RunError(403, 'home_authorization_revoked', 'HOME authorization ended');
    const { runId } = await this.engine.startRun({ ...input, instructions: mode.instructions });
    const run: LiveRun = {
      runId,
      sessionId: input.sessionId,
      mode,
      status: 'running',
      startedAt: Date.now(),
      endedAt: null,
      events: [],
      inputTokens: 0,
      outputTokens: 0,
      pending: new Map(),
      pendingClarifications: new Map(),
      currentTool: null,
      listeners: new Set(),
      controller: new AbortController(),
      lastEventId: null,
      timer: null,
      recovering: false,
      delegated: !!continuation, continuation,
    };
    this.armBudget(run);
    this.runs.set(runId, run);
    this.persistActive();
    this.prune();
    this.audit.record({ kind: 'run.start', runId, sessionId: input.sessionId, mode: mode.id });
    this.emit(run, { type: 'run.started', runId, sessionId: input.sessionId });
    this.armAuthorization(run);
    if (continuation && !await this.continuationAllowed(run)) void this.revokeAuthorization(run);
    void this.pump(run);
    return run;
  }

  /** Keeps the most recent finished runs so late SSE subscribers can still replay them. */
  private prune(): void {
    const finished = [...this.runs.values()].filter((r) => isTerminal(r.status));
    for (const r of finished.slice(0, Math.max(0, finished.length - FINISHED_RUNS_KEPT))) this.runs.delete(r.runId);
  }

  get(runId: string): RunRecord | undefined {
    return this.runs.get(runId);
  }

  active(): RunRecord[] {
    return [...this.runs.values()].filter((r) => !isTerminal(r.status));
  }

  all(): RunRecord[] {
    return [...this.runs.values()];
  }

  subscribe(runId: string, after: number, listener: (e: SequencedEvent) => void): () => void {
    const run = this.require(runId);
    for (const e of run.events) if (e.seq > after) listener(e);
    run.listeners.add(listener);
    return () => run.listeners.delete(listener);
  }

  async stop(runId: string, reason = 'user'): Promise<void> {
    const run = this.require(runId);
    if (isTerminal(run.status)) return;
    run.status = 'stopping';
    this.audit.record({ kind: 'run.stop', runId, reason });
    try {
      await this.engine.stopRun(runId);
    } catch (err) {
      this.audit.record({ kind: 'run.stop.engine_error', runId, reason: (err as Error).message });
    }
    const fallback = setTimeout(() => {
      if (!isTerminal(run.status)) this.finish(run, run.authorizationRevoked
        ? { type: 'run.failed', error: 'HOME authorization revoked; engine stop unconfirmed' }
        : { type: 'run.cancelled', reason: `stop_${reason}_unconfirmed` });
    }, STOP_FALLBACK_MS);
    fallback.unref?.();
  }

  async steer(runId: string, input: string): Promise<void> {
    const run = this.require(runId);
    await this.requireContinuation(run);
    if (!input.trim()) throw new RunError(400, 'invalid_steer_input', 'Steer input is empty');
    await this.engine.steerRun(runId, input);
    this.audit.record({ kind: 'run.steer', runId, sessionId: run.sessionId });
  }

  async clarify(runId: string, requestId: string, answer: string): Promise<void> {
    const run = this.require(runId);
    await this.requireContinuation(run);
    const pending = run.pendingClarifications.get(requestId);
    if (!pending) throw new RunError(409, 'clarification_not_pending', 'No matching clarification request is pending');
    if (!answer.trim() || answer.length > 16_384) throw new RunError(400, 'invalid_clarification_answer', 'Clarification answer is empty or too long');
    await this.engine.respondClarification(runId, requestId, pending.generation, answer);
    run.pendingClarifications.delete(requestId);
    if (run.status === 'waiting_for_approval' && run.pending.size === 0 && run.pendingClarifications.size === 0) run.status = 'running';
    this.audit.record({ kind: 'clarification.respond', runId, decision: 'allow' });
    this.emit(run, { type: 'clarification.resolved', requestId, answer, by: 'user' });
  }

  async approve(runId: string, requestId: string, choice: string): Promise<void> {
    const run = this.require(runId);
    await this.requireContinuation(run);
    const pending = run.pending.get(requestId);
    if (!pending) throw new RunError(409, 'approval_not_pending', 'No matching approval request is pending');
    if (!pending.choices.includes(choice)) throw new RunError(400, 'approval_choice_not_allowed', 'Choice is not allowed for this request');
    if (choice !== 'deny') {
      // Fail closed: granting a tool approval must be auditable. Denying
      // stays permitted (fail-safe direction).
      if (!this.audit.isAvailable()) throw new RunError(503, 'audit_unavailable', 'Audit log is unavailable; approval grants are blocked until it recovers');
      const decision = await this.security.authorize({
        action: choice === 'session' || choice === 'always' ? 'approval.widen' : 'approval.grant', tool: pending.tool, mode: run.mode.id, sessionId: run.sessionId, risk: classifyTool(pending.tool).risk,
      });
      this.audit.record({ kind: 'approval.widen', runId, tool: pending.tool, decision: decision.allow ? 'allow' : 'deny', reason: decision.reason });
      if (!decision.allow) throw new RunError(403, 'security_denied', decision.reason);
    }
    await this.requireContinuation(run);
    if (run.pending.get(requestId) !== pending) throw new RunError(409, 'approval_not_pending', 'Approval is no longer pending');
    await this.engine.respondApproval(runId, requestId, pending.generation, choice);
    run.pending.delete(requestId);
    if (run.status === 'waiting_for_approval' && run.pending.size === 0 && run.pendingClarifications.size === 0) run.status = 'running';
    this.audit.record({ kind: 'approval.respond', runId, tool: pending.tool, decision: choice === 'deny' ? 'deny' : 'allow', reason: choice });
    this.emit(run, { type: 'approval.resolved', requestId, choice, by: 'user' });
  }

  private require(runId: string): LiveRun {
    const run = this.runs.get(runId);
    if (!run) throw new RunError(404, 'run_not_found', 'Run not found');
    return run;
  }

  private async pump(run: LiveRun): Promise<void> {
    for (let attempt = 0; attempt <= STREAM_RETRIES && !isTerminal(run.status); attempt++) {
      if (attempt > 0) await this.sleep(500 * attempt);
      try {
        const history: EngineFrame[] = [];
        for await (const frame of this.engine.streamRun(run.runId, run.controller.signal, run.lastEventId)) {
          if (frame.event.type === 'replay.complete') {
            if (run.recovering) {
              await this.restoreReplay(run, history);
              run.recovering = false;
              if (isTerminal(run.status)) return;
            }
            continue;
          }
          if (run.recovering && frame.replayed === true) {
            if (history.length >= EVENT_BUFFER_LIMIT) {
              await this.violate(run, 'recovery_replay_overflow', 'Recovery history exceeds the safe limit');
              return;
            }
            history.push(frame);
            continue;
          }
          // Old engines provide no replay metadata. Never bypass the live policy in that case.
          if (run.recovering && history.length > 0) {
            await this.violate(run, 'recovery_replay_incomplete', 'Engine did not finish recovery history');
            return;
          }
          run.recovering = false;
          await this.handle(run, frame.event);
          if (frame.id) run.lastEventId = frame.id;
          if (isTerminal(run.status)) return;
        }
      } catch (err) {
        if (run.controller.signal.aborted) return;
        this.audit.record({ kind: 'run.stream_error', runId: run.runId, reason: err instanceof EngineError ? err.code : 'stream_error' });
      }
      if (await this.reconcileTerminal(run)) return;
    }
    if (isTerminal(run.status)) return;
    // Without a stream nothing supervises the run any more, so cancel it in the engine first.
    try {
      await this.engine.stopRun(run.runId);
    } catch {
      this.audit.record({ kind: 'run.stop_error', runId: run.runId, reason: 'engine_stream_lost' });
    }
    if (!isTerminal(run.status)) this.finish(run, { type: 'run.failed', error: 'engine_stream_lost' });
  }

  /** Rebuild settled history without repeating past authorization side effects.
   * Unsettled requests and in-flight tools still pass the current live policy.
   * The engine marks the exact replay/live boundary on its authenticated stream.
   */
  private async restoreReplay(run: LiveRun, history: readonly EngineFrame[]): Promise<void> {
    if (history.some(({ event }) => event.type === 'replay.truncated')) {
      await this.violate(run, 'recovery_replay_truncated', 'Recovery history is incomplete');
      return;
    }
    const activeTools = new Map<string, Extract<AgentEvent, { type: 'tool.started' }>>();
    const approvals = new Map<string, Extract<AgentEvent, { type: 'approval.request' }>>();
    const clarifications = new Map<string, Extract<AgentEvent, { type: 'clarification.request' }>>();
    for (const { event } of history) {
      switch (event.type) {
        case 'tool.started': activeTools.set(event.toolCallId, event); break;
        case 'tool.completed': activeTools.delete(event.toolCallId); break;
        case 'approval.request': approvals.set(event.requestId, event); break;
        case 'approval.resolved': approvals.delete(event.requestId); break;
        case 'clarification.request': clarifications.set(event.requestId, event); break;
        case 'clarification.resolved': clarifications.delete(event.requestId); break;
      }
    }
    const terminal = history.some(({ event }) => TERMINAL_EVENTS.has(event.type));
    for (const { event, id } of history) {
      if (id) run.lastEventId = id;
      if (event.type === 'tool.started') {
        run.currentTool = event.tool;
        this.emit(run, { ...event, preview: event.preview === undefined ? undefined : redact(event.preview) });
      } else if (event.type === 'approval.request') {
        if (!approvals.has(event.requestId) || terminal) {
          this.emit(run, { ...event, choices: [], description: redact(event.description), command: event.command === undefined ? undefined : redact(event.command) });
        }
      } else if (event.type === 'approval.resolved') {
        this.emit(run, event);
      } else if (event.type === 'clarification.request') {
        if (!clarifications.has(event.requestId) || terminal) this.emit(run, { ...event, choices: [], question: redact(event.question) });
      } else {
        await this.handle(run, event);
      }
      if (isTerminal(run.status)) return;
    }
    if (!['running', 'waiting_for_approval'].includes(run.status)) return;
    for (const event of activeTools.values()) {
      await this.checkLiveTool(run, event);
      if (!['running', 'waiting_for_approval'].includes(run.status)) return;
    }
    for (const event of approvals.values()) {
      await this.onApproval(run, event, event.tool);
      if (!['running', 'waiting_for_approval'].includes(run.status)) return;
    }
    for (const event of clarifications.values()) await this.onClarification(run, event);
  }

  /** Ask Hermes for the authoritative run state after its event stream drops or ends.
   * Live, queued and unknown executions stay active for stream retry/operator recovery rather
   * than inventing a completion.
   */
  private async reconcileTerminal(run: LiveRun): Promise<boolean> {
    if (isTerminal(run.status)) return true;
    let status;
    try {
      status = await this.engine.getRun(run.runId);
    } catch (error) {
      if (error instanceof EngineError && error.status === 404) {
        this.finish(run, { type: 'run.failed', error: 'engine_run_lost' });
        return true;
      }
      return false;
    }
    if (status.status === 'completed') {
      this.finish(run, { type: 'run.completed', output: status.output });
      return true;
    }
    if (status.status === 'failed') {
      this.finish(run, { type: 'run.failed', error: status.error ?? 'engine_run_failed' });
      return true;
    }
    if (status.status === 'cancelled') {
      this.finish(run, { type: 'run.cancelled', reason: 'engine_cancelled' });
      return true;
    }
    if (status.status === 'waiting_for_approval') run.status = 'waiting_for_approval';
    if (status.status === 'stopping') run.status = 'stopping';
    return false;
  }

  private async handle(run: LiveRun, event: AgentEvent): Promise<void> {
    if (run.authorizationRevoked) { if (TERMINAL_EVENTS.has(event.type)) this.finish(run, event); return; }
    if (run.delegated && ['tool.started','approval.request','clarification.request'].includes(event.type) && !await this.continuationAllowed(run)) {
      await this.revokeAuthorization(run); return;
    }
    switch (event.type) {
      case 'run.started':
        return;
      case 'tool.started':
        return this.onToolStarted(run, event);
      case 'tool.progress':
        return this.emit(run, { ...event, text: redact(event.text) });
      case 'approval.request':
        return this.onApproval(run, event);
      case 'approval.resolved':
        run.pending.delete(event.requestId);
        if (run.status === 'waiting_for_approval' && run.pending.size === 0 && run.pendingClarifications.size === 0) run.status = 'running';
        return;
      case 'clarification.request':
        return this.onClarification(run, event);
      case 'clarification.resolved':
        run.pendingClarifications.delete(event.requestId);
        if (run.status === 'waiting_for_approval' && run.pending.size === 0 && run.pendingClarifications.size === 0) run.status = 'running';
        return this.emit(run, event);
      case 'usage':
        run.inputTokens = Math.max(run.inputTokens, event.inputTokens);
        run.outputTokens = Math.max(run.outputTokens, event.outputTokens);
        this.emit(run, event);
        if (run.inputTokens + run.outputTokens > run.mode.maxTotalTokens) {
          await this.violate(run, 'budget_tokens', `Run exceeded ${run.mode.maxTotalTokens} tokens`);
        }
        return;
      default:
        if (TERMINAL_EVENTS.has(event.type)) return this.finish(run, event);
        this.emit(run, event);
    }
  }

  private async onToolStarted(run: LiveRun, event: Extract<AgentEvent, { type: 'tool.started' }>): Promise<void> {
    run.currentTool = event.tool;
    this.emit(run, { ...event, preview: event.preview === undefined ? undefined : redact(event.preview) });
    await this.checkLiveTool(run, event);
  }

  private async checkLiveTool(run: LiveRun, event: Extract<AgentEvent, { type: 'tool.started' }>): Promise<void> {
    const policy = classifyTool(event.tool);
    const verdict = checkToolForMode(run.mode, policy);
    if (!verdict.allowed) {
      this.audit.record({ kind: 'tool.execute', runId: run.runId, tool: event.tool, mode: run.mode.id, decision: 'deny', reason: verdict.code });
      return this.violate(run, verdict.code ?? 'mode_denied', `${event.tool} is not allowed in ${run.mode.id} mode`);
    }
    if (!policy.privileged) return;
    const decision = await this.security.authorize({ action: 'tool.execute', tool: event.tool, mode: run.mode.id, sessionId: run.sessionId, risk: policy.risk });
    this.audit.record({ kind: 'tool.execute', runId: run.runId, tool: event.tool, mode: run.mode.id, decision: decision.allow ? 'allow' : 'deny', reason: decision.reason });
    if (!decision.allow) await this.violate(run, 'security_denied', `${event.tool}: ${decision.reason}`);
  }

  private async onApproval(run: LiveRun, event: Extract<AgentEvent, { type: 'approval.request' }>, tool = run.currentTool ?? event.tool): Promise<void> {
    const policy = classifyTool(tool);
    const verdict = checkToolForMode(run.mode, policy);
    const decision = verdict.allowed
      ? await this.security.authorize({ action: 'approval.grant', tool, mode: run.mode.id, sessionId: run.sessionId, risk: policy.risk })
      : { allow: false, reason: verdict.code ?? 'mode_denied' };
    if (run.authorizationRevoked || isTerminal(run.status)) return;
    if (!decision.allow) {
      this.audit.record({ kind: 'approval.auto_deny', runId: run.runId, tool, decision: 'deny', reason: decision.reason });
      try {
        await this.engine.respondApproval(run.runId, event.requestId, event.generation, 'deny');
      } catch (err) {
        // A run we already stopped rejects late approval answers; that is not a failure.
        if (err instanceof EngineError && err.status === 409 && err.code === 'approval_not_pending') {
          // A replayed request may have been settled after the engine took its history snapshot.
          return;
        }
        if (run.status !== 'stopping') {
          this.audit.record({ kind: 'approval.respond_error', runId: run.runId, tool, reason: redact((err as Error).message) });
          await this.stop(run.runId, 'approval_auto_deny_failed');
        }
      }
      this.emit(run, { type: 'policy.violation', code: 'approval_denied_by_policy', message: `${tool}: ${decision.reason}` });
      this.emit(run, { type: 'approval.resolved', requestId: event.requestId, choice: 'deny', by: 'policy' });
      return;
    }
    const choices = event.choices.filter((c) => (run.mode.approvalChoices as string[]).includes(c));
    run.pending.set(event.requestId, { generation: event.generation, tool, choices });
    run.status = 'waiting_for_approval';
    this.emit(run, {
      ...event,
      tool,
      choices,
      command: event.command === undefined ? undefined : redact(event.command),
      description: redact(event.description),
    });
  }

  private async onClarification(run: LiveRun, event: Extract<AgentEvent, { type: 'clarification.request' }>): Promise<void> {
    run.pendingClarifications.set(event.requestId, { generation: event.generation, question: event.question, choices: event.choices });
    run.status = 'waiting_for_approval';
    this.audit.record({ kind: 'clarification.request', runId: run.runId, sessionId: run.sessionId });
    this.emit(run, { ...event, question: redact(event.question), choices: event.choices.map(redact) });
  }

  private async violate(run: LiveRun, code: string, message: string): Promise<void> {
    if (isTerminal(run.status)) return;
    this.emit(run, { type: 'policy.violation', code, message });
    await this.stop(run.runId, code);
  }

  private finish(run: LiveRun, event: AgentEvent): void {
    if (isTerminal(run.status)) return;
    run.status = event.type === 'run.completed' ? 'completed' : event.type === 'run.failed' ? 'failed' : 'cancelled';
    run.endedAt = Date.now();
    run.pending.clear();
    run.pendingClarifications.clear();
    if (run.timer) clearTimeout(run.timer);
    if (run.authorizationTimer) clearTimeout(run.authorizationTimer);
    run.continuation = undefined;
    this.emit(run, event.type === 'run.failed' ? { ...event, error: redact(event.error) } : event);
    this.audit.record({ kind: 'run.end', runId: run.runId, reason: run.status });
    run.controller.abort();
    this.persistActive();
  }

  private emit(run: LiveRun, event: AgentEvent): void {
    const seq = (run.events.at(-1)?.seq ?? 0) + 1;
    const entry = { seq, event };
    run.events.push(entry);
    if (run.events.length > EVENT_BUFFER_LIMIT) run.events.shift();
    for (const l of run.listeners) l(entry);
  }
}

export function isTerminal(status: RunStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}
