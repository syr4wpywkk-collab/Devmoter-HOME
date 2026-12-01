import { FAST_CHAT_MAX_TEXT_BYTES, isObject } from "@devmoter/contracts";

export type SendOutcome = "accepted" | "not-dispatched" | "unknown";
export function validChatText(text: string): boolean {
  return Boolean(text.trim()) && !text.includes("\0") && new TextEncoder().encode(text).length <= FAST_CHAT_MAX_TEXT_BYTES;
}
export function classifySendReply(status: number, value: unknown, requestId: string): SendOutcome {
  if (!isObject(value)) return "unknown";
  if (status === 200 && value.version === 1 && value.backend === "codex" && value.accepted === true &&
      value.requestId === requestId && typeof value.turnId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value.turnId)) return "accepted";
  if (status >= 400 && status < 600 && value.outcome === "not-dispatched") return "not-dispatched";
  return "unknown";
}
