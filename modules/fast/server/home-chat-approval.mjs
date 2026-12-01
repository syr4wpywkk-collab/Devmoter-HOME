import { randomBytes } from "node:crypto";

export const HOME_CHAT_DECLINE_PATH = "/v1/home/chat/decline";
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const TICKET = /^dsachat_[0-9a-f]{64}$/;
const METHODS = new Map([
  ["item/commandExecution/requestApproval", "command"],
  ["item/fileChange/requestApproval", "file-change"]
]);
const identities = new WeakMap();

function instanceId(request) {
  let id = identities.get(request);
  if (!id) {
    id = randomBytes(32).toString("hex");
    identities.set(request, id);
  }
  return id;
}
function matches(request, threadId, turnId) {
  return request && typeof request === "object" &&
    request.params?.threadId === threadId && request.params?.turnId === turnId &&
    METHODS.has(request.method);
}
export function projectPendingApprovals(requests, threadId, turnId, redact) {
  if (!(requests instanceof Map) || !ID.test(threadId) || typeof turnId !== "string" || !ID.test(turnId)) return [];
  const result = [];
  for (const request of requests.values()) {
    if (!matches(request, threadId, turnId)) continue;
    const kind = METHODS.get(request.method);
    const command = typeof request.params.command === "string" ? request.params.command : "";
    const reason = typeof request.params.reason === "string" ? request.params.reason : "";
    const description = redact(kind === "command" ? command || reason : reason);
    result.push({ approvalId: instanceId(request), turnId, kind, description: String(description || "").slice(0, 2048) });
    if (result.length >= 10) break;
  }
  return result;
}
export function parseDecline(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 7 ||
      value.version !== 1 || value.backend !== "codex" || value.action !== "decline-approval" ||
      typeof value.threadId !== "string" || !ID.test(value.threadId) ||
      typeof value.turnId !== "string" || !ID.test(value.turnId) ||
      typeof value.approvalId !== "string" || !DIGEST.test(value.approvalId) ||
      typeof value.ticket !== "string" || !TICKET.test(value.ticket)) return null;
  return { threadId: value.threadId, turnId: value.turnId, approvalId: value.approvalId, ticket: value.ticket };
}
/** Resolve the original pending object immediately before the synchronous response.
 * A reused RPC id or restarted backend cannot match an old approval instance.
 * Deliberately no accept / acceptForSession path.
 */
export async function declineDelegatedApproval(payload, { authorize, requests, decline }) {
  const input = parseDecline(payload);
  const fail = (status, error, outcome = "not-dispatched") => ({ status, body: { error, outcome } });
  if (!input) return fail(400, "invalid-request");
  let dispatched = false;
  try {
    if (!await authorize(input)) return fail(403, "delegation-denied");
    for (const [key, request] of requests.entries()) {
      if (!matches(request, input.threadId, input.turnId) || identities.get(request) !== input.approvalId) continue;
      if (requests.get(key) !== request || String(request.id) !== String(key)) return fail(409, "approval-stale");
      dispatched = true;
      decline(request.id, "decline");
      return { status: 200, body: { version: 1, backend: "codex", accepted: true, threadId: input.threadId, turnId: input.turnId, approvalId: input.approvalId } };
    }
    return fail(409, "approval-stale");
  } catch { return fail(503, "approval-unavailable", dispatched ? "unknown" : "not-dispatched"); }
}
