import { z } from 'zod';

/** Normalized event stream the DevMoter UI consumes, independent of the engine. */
export const AgentEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('run.started'), runId: z.string(), sessionId: z.string().nullable() }),
  z.object({ type: z.literal('message.delta'), delta: z.string() }),
  z.object({ type: z.literal('message.interim'), text: z.string() }),
  z.object({ type: z.literal('reasoning.summary'), text: z.string() }),
  z.object({
    type: z.literal('tool.started'),
    toolCallId: z.string(),
    tool: z.string(),
    preview: z.string().optional(),
  }),
  z.object({ type: z.literal('tool.progress'), toolCallId: z.string(), tool: z.string(), text: z.string() }),
  z.object({
    type: z.literal('tool.completed'),
    toolCallId: z.string(),
    tool: z.string(),
    ok: z.boolean(),
    durationMs: z.number().optional(),
  }),
  z.object({ type: z.literal('subagent.start'), id: z.string(), goal: z.string() }),
  z.object({ type: z.literal('subagent.complete'), id: z.string(), ok: z.boolean(), summary: z.string().optional() }),
  z.object({
    type: z.literal('approval.request'),
    requestId: z.string(),
    generation: z.number().nullable(),
    tool: z.string(),
    description: z.string(),
    command: z.string().optional(),
    choices: z.array(z.string()),
  }),
  z.object({ type: z.literal('approval.resolved'), requestId: z.string(), choice: z.string(), by: z.enum(['user', 'policy']) }),
  z.object({
    type: z.literal('clarification.request'),
    requestId: z.string(),
    generation: z.number().nullable(),
    question: z.string(),
    choices: z.array(z.string()),
    multiSelect: z.boolean().optional(),
  }),
  z.object({ type: z.literal('clarification.resolved'), requestId: z.string(), answer: z.string().optional(), by: z.enum(['user', 'engine']) }),
  z.object({ type: z.literal('run.steered'), accepted: z.boolean() }),
  // Internal engine transport marker; never emitted to UI clients.
  z.object({ type: z.literal('replay.complete') }),
  z.object({ type: z.literal('replay.truncated'), oldestRetainedSeq: z.number(), requestedSeq: z.number().optional() }),
  z.object({
    type: z.literal('usage'),
    inputTokens: z.number(),
    outputTokens: z.number(),
    contextTokens: z.number().optional(),
    contextLimit: z.number().optional(),
  }),
  z.object({ type: z.literal('policy.violation'), code: z.string(), message: z.string() }),
  z.object({ type: z.literal('run.completed'), output: z.string().optional() }),
  z.object({ type: z.literal('run.failed'), error: z.string() }),
  z.object({ type: z.literal('run.cancelled'), reason: z.string().optional() }),
]);
export type AgentEvent = z.infer<typeof AgentEvent>;

export const TERMINAL_EVENTS = new Set(['run.completed', 'run.failed', 'run.cancelled']);
