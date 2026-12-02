import { isObject } from "@devmoter/contracts";

const BACKENDS = ["codex", "opencode", "devin"] as const;
const MAX_SESSIONS = 20;
type Backend = (typeof BACKENDS)[number];

function safeText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max) || null;
}
function count(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
function time(value: unknown): string | null {
  const ms = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN;
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) && ms > 0 ? date.toISOString() : null;
}
function backend(value: unknown): value is Backend {
  return BACKENDS.some(id => id === value);
}

/** Explicit allowlist projection of the validated FAST integration summary.
 * Never forward its raw provider data, credentials, URLs, project paths or arbitrary upstream fields.
 * The summary uses the existing module-scoped HOME service credential; no new scope is required.
 */
export function projectFastWorkspace(summary: unknown) {
  if (!isObject(summary) || summary.module !== "fast" || !isObject(summary.aiSessions)) return null;
  const ai = summary.aiSessions;
  if (!Array.isArray(ai.items) || !isObject(ai.byBackend)) return null;
  const byBackend = ai.byBackend;
  const backends = BACKENDS.map(id => {
    const item = byBackend[id];
    return {
      id,
      available: isObject(item) && typeof item.available === "boolean" ? item.available : null,
      total: isObject(item) ? count(item.total) : null,
      active: isObject(item) ? count(item.active) : null
    };
  });
  const sessions: { id: string; backend: Backend; title: string | null; active: boolean | null; updatedAt: string | null }[] = [];
  const seen = new Set<string>();
  for (const item of ai.items.slice(0, MAX_SESSIONS)) {
    if (!isObject(item) || !backend(item.backend)) continue;
    const id = safeText(item.id, 200);
    if (!id || seen.has(item.backend + ":" + id)) continue;
    seen.add(item.backend + ":" + id);
    sessions.push({
      id, backend: item.backend, title: safeText(item.title, 180),
      active: typeof item.active === "boolean" ? item.active : null,
      updatedAt: time(item.updatedAt)
    });
  }
  return {
    schemaVersion: 1 as const,
    module: "fast" as const,
    mode: "read-only" as const,
    generatedAt: time(summary.generatedAt),
    total: count(ai.total),
    active: count(ai.active),
    backends,
    sessions
  };
}
