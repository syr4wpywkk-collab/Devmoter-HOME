import type { IncomingMessage, ServerResponse } from "node:http";
import { parseFastChatRequest, parseFastInterruptRequest, parseFastDeclineRequest, parseFastAcceptRequest, parseFastApprovalPreviews, parseFastExecution, isObject } from "@devmoter/contracts";
import type { HomeAuth, AuthFetcher } from "./home-auth.ts";
import { parseLoopbackUrl } from "./loopback.ts";
import { readHomeServiceToken } from "./service-token.ts";
import { readCapped } from "./module-status.ts";
import { sendJson } from "./http.ts";

function originMatches(req: IncomingMessage): boolean {
  try {
    const origin = new URL(req.headers.origin ?? "");
    return ["http:", "https:"].includes(origin.protocol) && origin.host === req.headers.host &&
      !origin.username && !origin.password && origin.pathname === "/" && !origin.search && !origin.hash;
  } catch { return false; }
}

async function body(req: IncomingMessage, limit = 4096): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const data = Buffer.from(chunk);
    size += data.length;
    if (size > limit) throw new Error("body-too-large");
    chunks.push(data);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export function projectHistory(value: unknown, threadId: string) {
  if (!isObject(value) || value.version !== 1 || value.backend !== "codex" || value.threadId !== threadId ||
      typeof value.truncated !== "boolean" || !Array.isArray(value.messages) || value.messages.length > 100) return null;
  const messages: { role: "user" | "assistant"; text: string }[] = [];
  let size = 0;
  for (const item of value.messages) {
    if (!isObject(item) || (item.role !== "user" && item.role !== "assistant") || typeof item.text !== "string" ||
        item.text.length > 8192) return null;
    size += item.text.length;
    if (size > 65536) return null;
    messages.push({ role: item.role, text: item.text });
  }
  const execution = value.execution === undefined ? undefined : parseFastExecution(value.execution);
  if (execution === null) return null;
  const approvals = value.approvals === undefined ? undefined : parseFastApprovalPreviews(value.approvals, execution?.turnId ?? null);
  if (approvals === null) return null;
  return { version: 1, backend: "codex", threadId, messages, truncated: value.truncated, ...(execution ? { execution } : {}), ...(approvals ? { approvals } : {}) };
}

export async function handleFastChatRead(req: IncomingMessage, res: ServerResponse, auth: HomeAuth, env: NodeJS.ProcessEnv,
  fetcher: AuthFetcher = (url, init) => fetch(url, init)): Promise<void> {
  const fail = (status: number) => sendJson(res, status, { error: status === 401 ? "login-required" : status === 403 ? "history-denied" : "history-unavailable" });
  if (env.DEVMOTER_HOME_FAST_CHAT !== "1") { fail(404); return; }
  if (req.method !== "POST") { res.setHeader("Allow", "POST"); fail(405); return; }
  if (auth.mode !== "required") { fail(401); return; }
  if (!originMatches(req) || req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") { fail(403); return; }
  let input;
  try { input = parseFastChatRequest(await body(req)); }
  catch { fail(400); return; }
  if (!input || input.action !== "read-thread") { fail(400); return; }
  const base = parseLoopbackUrl(env.DEVMOTER_HOME_FAST_URL);
  const credential = await readHomeServiceToken(env);
  if (!base || !credential) { fail(503); return; }
  try {
    const minted = await auth.mintFastRead(req, input.threadId);
    if ("status" in minted) { fail(minted.status); return; }
    const response = await fetcher(new URL("/v1/home/chat/read", base), {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(15000),
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ ...input, ticket: minted.ticket })
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      fail([401,403,429].includes(response.status) ? response.status : 503); return;
    }
    const raw = await readCapped(response, 512 * 1024);
    const projected = raw ? projectHistory(JSON.parse(raw), input.threadId) : null;
    if (!projected) { fail(503); return; }
    // Recheck session before returning protected content after an asynchronous read.
    const session = await auth.check(req);
    if (session === "none" || session === "unavailable") { fail(session === "none" ? 401 : 503); return; }
    sendJson(res, 200, projected);
  } catch { fail(503); }
}

/** Sending is independently opt-in, and never retried automatically. Once a
 * request is forwarded, a lost response means the outcome is unknown. */
export async function handleFastChatSend(req: IncomingMessage, res: ServerResponse, auth: HomeAuth, env: NodeJS.ProcessEnv,
  fetcher: AuthFetcher = (url, init) => fetch(url, init)): Promise<void> {
  const fail = (status: number, error: string, outcome = "not-dispatched") => sendJson(res, status, { error, outcome });
  if (env.DEVMOTER_HOME_FAST_CHAT !== "1" || env.DEVMOTER_HOME_FAST_SEND !== "1") { fail(404, "not-found"); return; }
  if (req.method !== "POST") { res.setHeader("Allow", "POST"); fail(405, "method-not-allowed"); return; }
  if (auth.mode !== "required") { fail(401, "login-required"); return; }
  if (!originMatches(req) || req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") { fail(403, "send-denied"); return; }
  let input;
  try { input = parseFastChatRequest(await body(req, 128 * 1024)); }
  catch { fail(400, "invalid-request"); return; }
  if (!input || input.action !== "send-message") { fail(400, "invalid-request"); return; }
  const base = parseLoopbackUrl(env.DEVMOTER_HOME_FAST_URL);
  const credential = await readHomeServiceToken(env);
  if (!base || !credential) { fail(503, "send-unavailable"); return; }
  let forwarded = false;
  try {
    const minted = await auth.mintFastSend(req, input.threadId, input.requestId, input.text);
    if ("status" in minted) { fail(minted.status, "send-denied"); return; }
    forwarded = true;
    const response = await fetcher(new URL("/v1/home/chat/send", base), {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(45000),
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ ...input, ticket: minted.ticket })
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      fail(response.status === 409 ? 409 : 503, "send-outcome-unknown", "unknown");
      return;
    }
    const raw = await readCapped(response, 4096);
    const result: unknown = raw ? JSON.parse(raw) : null;
    if (!isObject(result) || result.version !== 1 || result.backend !== "codex" || result.accepted !== true ||
        typeof result.turnId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(result.turnId)) {
      fail(503, "send-outcome-unknown", "unknown"); return;
    }
    const session = await auth.check(req);
    if (session === "none" || session === "unavailable") {
      fail(session === "none" ? 401 : 503, "send-outcome-unknown", "unknown"); return;
    }
    sendJson(res, 200, { version: 1, backend: "codex", accepted: true, turnId: result.turnId, requestId: input.requestId });
  } catch { fail(503, forwarded ? "send-outcome-unknown" : "send-unavailable", forwarded ? "unknown" : "not-dispatched"); }
}

/** Interrupt is separately enabled and bound to the exact turn. No automatic retry. */
export async function handleFastChatInterrupt(req: IncomingMessage, res: ServerResponse, auth: HomeAuth, env: NodeJS.ProcessEnv,
  fetcher: AuthFetcher = (url, init) => fetch(url, init)): Promise<void> {
  const fail = (status: number, error: string, outcome = "not-dispatched") => sendJson(res, status, { error, outcome });
  if (env.DEVMOTER_HOME_FAST_CHAT !== "1" || env.DEVMOTER_HOME_FAST_INTERRUPT !== "1") { fail(404, "not-found"); return; }
  if (req.method !== "POST") { res.setHeader("Allow", "POST"); fail(405, "method-not-allowed"); return; }
  if (auth.mode !== "required") { fail(401, "login-required"); return; }
  if (!originMatches(req) || req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") { fail(403, "interrupt-denied"); return; }
  let input;
  try { input = parseFastInterruptRequest(await body(req)); }
  catch { fail(400, "invalid-request"); return; }
  if (!input) { fail(400, "invalid-request"); return; }
  const base = parseLoopbackUrl(env.DEVMOTER_HOME_FAST_URL);
  const credential = await readHomeServiceToken(env);
  if (!base || !credential) { fail(503, "interrupt-unavailable"); return; }
  let forwarded = false;
  try {
    const minted = await auth.mintFastInterrupt(req, input.threadId, input.turnId);
    if ("status" in minted) { fail(minted.status, "interrupt-denied"); return; }
    forwarded = true;
    const response = await fetcher(new URL("/v1/home/chat/interrupt", base), {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(15000),
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ ...input, ticket: minted.ticket })
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      fail(503, "interrupt-outcome-unknown", "unknown"); return;
    }
    const raw = await readCapped(response, 4096);
    const result: unknown = raw ? JSON.parse(raw) : null;
    if (!isObject(result) || result.version !== 1 || result.backend !== "codex" || result.accepted !== true ||
        result.threadId !== input.threadId || result.turnId !== input.turnId) {
      fail(503, "interrupt-outcome-unknown", "unknown"); return;
    }
    const session = await auth.check(req);
    if (session === "none" || session === "unavailable") {
      fail(session === "none" ? 401 : 503, "interrupt-outcome-unknown", "unknown"); return;
    }
    sendJson(res, 200, { version: 1, backend: "codex", accepted: true, threadId: input.threadId, turnId: input.turnId });
  } catch { fail(503, "interrupt-unavailable", forwarded ? "unknown" : "not-dispatched"); }
}

/** Declining an approval never authorizes execution. */
export async function handleFastChatDecline(req: IncomingMessage, res: ServerResponse, auth: HomeAuth, env: NodeJS.ProcessEnv,
  fetcher: AuthFetcher = (url, init) => fetch(url, init)): Promise<void> {
  const fail = (status: number, error: string, outcome = "not-dispatched") => sendJson(res, status, { error, outcome });
  if (env.DEVMOTER_HOME_FAST_CHAT !== "1" || env.DEVMOTER_HOME_FAST_DECLINE !== "1") { fail(404, "not-found"); return; }
  if (req.method !== "POST") { res.setHeader("Allow", "POST"); fail(405, "method-not-allowed"); return; }
  if (auth.mode !== "required") { fail(401, "login-required"); return; }
  if (!originMatches(req) || req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") { fail(403, "decline-denied"); return; }
  let input;
  try { input = parseFastDeclineRequest(await body(req)); }
  catch { fail(400, "invalid-request"); return; }
  if (!input) { fail(400, "invalid-request"); return; }
  const base = parseLoopbackUrl(env.DEVMOTER_HOME_FAST_URL);
  const credential = await readHomeServiceToken(env);
  if (!base || !credential) { fail(503, "decline-unavailable"); return; }
  let forwarded = false;
  try {
    const minted = await auth.mintFastDecline(req, input.threadId, input.turnId, input.approvalId);
    if ("status" in minted) { fail(minted.status, "decline-denied"); return; }
    forwarded = true;
    const response = await fetcher(new URL("/v1/home/chat/decline", base), {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(15000),
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ ...input, ticket: minted.ticket })
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      fail(503, "decline-outcome-unknown", "unknown"); return;
    }
    const raw = await readCapped(response, 4096);
    const result: unknown = raw ? JSON.parse(raw) : null;
    if (!isObject(result) || result.version !== 1 || result.backend !== "codex" || result.accepted !== true ||
        result.threadId !== input.threadId || result.turnId !== input.turnId || result.approvalId !== input.approvalId) {
      fail(503, "decline-outcome-unknown", "unknown"); return;
    }
    const session = await auth.check(req);
    if (session === "none" || session === "unavailable") {
      fail(session === "none" ? 401 : 503, "decline-outcome-unknown", "unknown"); return;
    }
    sendJson(res, 200, { version: 1, backend: "codex", accepted: true, threadId: input.threadId, turnId: input.turnId, approvalId: input.approvalId });
  } catch { fail(503, "decline-unavailable", forwarded ? "unknown" : "not-dispatched"); }
}

/** Explicit one-time acceptance requires the server's exact full review. */
export async function handleFastChatAccept(req: IncomingMessage, res: ServerResponse, auth: HomeAuth, env: NodeJS.ProcessEnv,
  fetcher: AuthFetcher = (url, init) => fetch(url, init)): Promise<void> {
  const fail = (status: number, error: string, outcome = "not-dispatched") => sendJson(res, status, { error, outcome });
  if (env.DEVMOTER_HOME_FAST_CHAT !== "1" || env.DEVMOTER_HOME_FAST_DECLINE !== "1" || env.DEVMOTER_HOME_FAST_ACCEPT !== "1") { fail(404, "not-found"); return; }
  if (req.method !== "POST") { res.setHeader("Allow", "POST"); fail(405, "method-not-allowed"); return; }
  if (auth.mode !== "required") { fail(401, "login-required"); return; }
  if (!originMatches(req) || req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") { fail(403, "accept-denied"); return; }
  let input;
  try { input = parseFastAcceptRequest(await body(req)); }
  catch { fail(400, "invalid-request"); return; }
  if (!input) { fail(400, "invalid-request"); return; }
  const base = parseLoopbackUrl(env.DEVMOTER_HOME_FAST_URL);
  const credential = await readHomeServiceToken(env);
  if (!base || !credential) { fail(503, "accept-unavailable"); return; }
  let forwarded = false;
  try {
    const minted = await auth.mintFastAccept(req, input.threadId, input.turnId, input.approvalId);
    if ("status" in minted) { fail(minted.status, "accept-denied"); return; }
    forwarded = true;
    const response = await fetcher(new URL("/v1/home/chat/accept", base), {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(15000),
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ ...input, ticket: minted.ticket })
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      fail(503, "accept-outcome-unknown", "unknown"); return;
    }
    const raw = await readCapped(response, 4096);
    const result: unknown = raw ? JSON.parse(raw) : null;
    if (!isObject(result) || result.version !== 1 || result.backend !== "codex" || result.accepted !== true ||
        result.threadId !== input.threadId || result.turnId !== input.turnId || result.approvalId !== input.approvalId) {
      fail(503, "accept-outcome-unknown", "unknown"); return;
    }
    const session = await auth.check(req);
    if (session === "none" || session === "unavailable") {
      fail(session === "none" ? 401 : 503, "accept-outcome-unknown", "unknown"); return;
    }
    sendJson(res, 200, { version: 1, backend: "codex", accepted: true, threadId: input.threadId, turnId: input.turnId, approvalId: input.approvalId });
  } catch { fail(503, "accept-unavailable", forwarded ? "unknown" : "not-dispatched"); }
}
