import { HOME_API_PREFIX } from "@devmoter/contracts";

export const FAST_UI_API_PREFIX = HOME_API_PREFIX + "/workspaces/fast-ui";
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

function extractSuffix(raw: string): string | null {
  if (!raw.startsWith(FAST_UI_API_PREFIX + "/")) return null;
  const suffix = raw.slice(FAST_UI_API_PREFIX.length + 1);
  if (!suffix || suffix.includes("..") || suffix.includes("\\")) return null;
  return suffix;
}

/**
 * Policy matcher for #323 (FAST terminal integration).
 * Validates explicit terminal HTTP/WebSocket routes without allowing arbitrary paths or host forwarding.
 */
export function matchFastTerminalRoute(method: string, raw: string): string | null {
  const suffix = extractSuffix(raw);
  if (!suffix) return null;
  if ((method === "GET" || method === "POST") && suffix === "terminal/sessions") {
    return "/api/" + suffix;
  }
  const claim = suffix.match(/^terminal\/sessions\/([a-f0-9-]{36})\/claim$/);
  if (method === "POST" && claim && UUID.test(claim[1]!)) {
    return "/api/" + suffix;
  }
  const socket = suffix.match(/^terminal\/sessions\/([a-f0-9-]{36})\/socket(?:\?after=([0-9]{1,12}))?$/);
  if (method === "GET" && socket && UUID.test(socket[1]!)) {
    return "/api/" + suffix;
  }
  const item = suffix.match(/^terminal\/sessions\/([A-Za-z0-9_-]{1,128})(?:\/(input|stream|socket-ticket))?(?:\?after=([0-9]{1,12}))?$/);
  if (!item || !ID.test(item[1]!)) return null;
  const action = item[2] || "";
  const hasAfter = item[3] !== undefined;
  if (method === "GET" && action === "" && !hasAfter) return "/api/" + suffix;
  if (method === "GET" && action === "stream") return "/api/" + suffix;
  if (method === "POST" && (action === "input" || action === "socket-ticket") && !hasAfter) return "/api/" + suffix;
  if (method === "DELETE" && action === "" && !hasAfter) return "/api/" + suffix;
  return null;
}

/**
 * Policy matcher for #324 (FAST attachments & existing file operations).
 * Enforces explicit project/artifact IDs and read-only preview/download boundaries.
 */
export function matchFastFilesRoute(method: string, raw: string): string | null {
  const suffix = extractSuffix(raw);
  if (!suffix) return null;
  if (method === "POST" && suffix === "llm/attachments") return "/api/" + suffix;
  const llmDel = suffix.match(/^llm\/attachments\/([A-Za-z0-9_-]{1,128})$/);
  if (method === "DELETE" && llmDel) return "/api/" + suffix;
  const projFiles = suffix.match(/^projects\/([A-Za-z0-9_-]{1,128})\/(files|preview|artifacts)$/);
  if (projFiles) {
    if (method === "GET") return "/api/" + suffix;
    if (method === "POST" && projFiles[2] === "artifacts") return "/api/" + suffix;
  }
  const artifact = suffix.match(/^artifacts\/([A-Za-z0-9_-]{1,128})\/(preview|download)$/);
  if (method === "GET" && artifact) return "/api/" + suffix;
  return null;
}

/**
 * Policy matcher for #325 (FAST project management & editing).
 * Restricts mutations to explicit project endpoints and validated IDs.
 */
export function matchFastProjectsRoute(method: string, raw: string): string | null {
  const suffix = extractSuffix(raw);
  if (!suffix) return null;
  if ((method === "GET" || method === "POST") && suffix === "projects") return "/api/" + suffix;
  const git = suffix.match(/^projects\/([A-Za-z0-9_-]{1,128})\/git\/(status|files|diff)$/);
  if (method === "GET" && git) return "/api/" + suffix;
  const idx = suffix.match(/^projects\/([A-Za-z0-9_-]{1,128})\/index(?:\/(rebuild|status))?$/);
  if (idx) {
    const action = idx[2] || "";
    if (method === "GET" && action === "status") return "/api/" + suffix;
    if (method === "POST" && action === "rebuild") return "/api/" + suffix;
    if (method === "DELETE" && action === "") return "/api/" + suffix;
  }
  return null;
}
