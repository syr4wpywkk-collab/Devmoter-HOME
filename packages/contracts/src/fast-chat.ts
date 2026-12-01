/** Proposed native HOME → FAST chat boundary. Parsing is not authorization.
 * Only the host may choose a model, execution policy, working directory,
 * tools, credentials or sandbox. Never expose generic RPC through HOME.
 */
export const FAST_CHAT_MAX_TEXT_BYTES = 16 * 1024;
export type FastChatRequest =
  | { version: 1; backend: "codex"; action: "read-thread"; threadId: string }
  | { version: 1; backend: "codex"; action: "send-message"; threadId: string; requestId: string; text: string };

const ID = /^[A-Za-z0-9_-]{1,128}$/;
function isId(v: unknown): v is string {
  return typeof v === "string" && ID.test(v);
}
function exactKeys(v: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(v);
  return keys.length === expected.length && keys.every(key => expected.includes(key));
}

export function parseFastChatRequest(value: unknown): FastChatRequest | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (v.version !== 1 || v.backend !== "codex" || !isId(v.threadId)) return null;
  if (v.action === "read-thread" && exactKeys(v, ["version", "backend", "action", "threadId"])) {
    return { version: 1, backend: "codex", action: "read-thread", threadId: v.threadId };
  }
  if (v.action === "send-message" &&
      exactKeys(v, ["version", "backend", "action", "threadId", "requestId", "text"]) &&
      isId(v.requestId) && typeof v.text === "string" && v.text.trim() &&
      !v.text.includes("\u0000") && new TextEncoder().encode(v.text).length <= FAST_CHAT_MAX_TEXT_BYTES) {
    return { version: 1, backend: "codex", action: "send-message", threadId: v.threadId, requestId: v.requestId, text: v.text };
  }
  return null;
}

/** Describes the required owner-authorized FAST operation, not a capability token.
 * The live adapter must verify the owner, session, resource and permission and
 * use FAST's existing enforcement path before executing this mapping.
 */
export function describeFastChatOperation(request: FastChatRequest) {
  return request.action === "read-thread"
    ? { method: "thread/read" as const, permission: "read" as const, params: { threadId: request.threadId, includeTurns: true } }
    : { method: "turn/start" as const, permission: "execute" as const, operationId: request.requestId,
        params: { threadId: request.threadId, input: [{ type: "text" as const, text: request.text }], clientUserMessageId: request.requestId } };
}

/** Read-only execution projection; unfamiliar states must not imply completion. */
export const FAST_EXECUTION_STATES = ["unknown", "idle", "running", "waiting_for_approval", "waiting_for_input", "completed", "failed", "interrupted"] as const;
export type FastExecutionState = (typeof FAST_EXECUTION_STATES)[number];
export interface FastExecution {
  state: FastExecutionState;
  turnId: string | null;
}
export function parseFastExecution(value: unknown): FastExecution | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (!FAST_EXECUTION_STATES.some(state => state === v.state) || (v.turnId !== null && !isId(v.turnId))) return null;
  return { state: v.state as FastExecutionState, turnId: v.turnId as string | null };
}
export function isFastTurnFinished(execution: FastExecution | null, turnId: string): boolean {
  return execution?.turnId === turnId && ["completed", "failed", "interrupted"].includes(execution.state);
}

/** Cancellation is a distinct operation, never a generic RPC override. */
export type FastInterruptRequest = { version: 1; backend: "codex"; action: "interrupt-turn"; threadId: string; turnId: string };
export function parseFastInterruptRequest(value: unknown): FastInterruptRequest | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (!exactKeys(v, ["version", "backend", "action", "threadId", "turnId"]) ||
      v.version !== 1 || v.backend !== "codex" || v.action !== "interrupt-turn" || !isId(v.threadId) || !isId(v.turnId)) return null;
  return { version: 1, backend: "codex", action: "interrupt-turn", threadId: v.threadId, turnId: v.turnId };
}

export type FastDeclineRequest = { version: 1; backend: "codex"; action: "decline-approval"; threadId: string; turnId: string; approvalId: string };
const APPROVAL_ID = /^[0-9a-f]{64}$/;
export function parseFastDeclineRequest(value: unknown): FastDeclineRequest | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (!exactKeys(v, ["version", "backend", "action", "threadId", "turnId", "approvalId"]) ||
      v.version !== 1 || v.backend !== "codex" || v.action !== "decline-approval" || !isId(v.threadId) || !isId(v.turnId) ||
      typeof v.approvalId !== "string" || !APPROVAL_ID.test(v.approvalId)) return null;
  return { version: 1, backend: "codex", action: "decline-approval", threadId: v.threadId, turnId: v.turnId, approvalId: v.approvalId };
}
export type FastAcceptRequest = Omit<FastDeclineRequest, "action"> & { action: "accept-approval" };
export function parseFastAcceptRequest(value: unknown): FastAcceptRequest | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (v.action !== "accept-approval") return null;
  const parsed = parseFastDeclineRequest({ ...v, action: "decline-approval" });
  return parsed ? { ...parsed, action: "accept-approval" } : null;
}
export const FAST_APPROVAL_SAFETY = ["unavailable", "loop-paused", "high-risk", "review-required"] as const;
export type FastApprovalSafety = (typeof FAST_APPROVAL_SAFETY)[number];
export interface FastApprovalPreview {
  approvalId: string;
  turnId: string;
  kind: "command" | "file-change";
  description: string;
  safety: FastApprovalSafety;
  review?: { command: string; cwd: string; reason: string; itemId: string };
}
export function parseFastApprovalPreviews(value: unknown, turnId: string | null): FastApprovalPreview[] | null {
  if (!Array.isArray(value) || value.length > 10) return null;
  const items: FastApprovalPreview[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const v = item as Record<string, unknown>;
    if (typeof v.approvalId !== "string" || !APPROVAL_ID.test(v.approvalId) || seen.has(v.approvalId) ||
        !isId(v.turnId) || v.turnId !== turnId || (v.kind !== "command" && v.kind !== "file-change") ||
        typeof v.description !== "string" || v.description.length > 2048 ||
        (v.safety !== undefined && !FAST_APPROVAL_SAFETY.some(state => state === v.safety))) return null;
    let review: FastApprovalPreview["review"];
    if (v.review !== undefined) {
      if (!v.review || typeof v.review !== "object" || Array.isArray(v.review) || v.kind !== "command" || v.safety !== "review-required") return null;
      const r = v.review as Record<string, unknown>;
      if (!exactKeys(r, ["command", "cwd", "reason", "itemId"]) ||
          typeof r.command !== "string" || !r.command.trim() || r.command.length > 2048 ||
          typeof r.cwd !== "string" || !r.cwd.startsWith("/") || r.cwd.length > 2048 ||
          typeof r.reason !== "string" || r.reason.length > 2048 || !isId(r.itemId)) return null;
      review = { command: r.command, cwd: r.cwd, reason: r.reason, itemId: r.itemId };
    }
    seen.add(v.approvalId);
    items.push({ approvalId: v.approvalId, turnId: v.turnId, kind: v.kind, description: v.description, safety: (v.safety ?? "unavailable") as FastApprovalSafety, ...(review ? { review } : {}) });
  }
  return items;
}
