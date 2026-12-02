// Preview-only history. Never stores credentials or upstream identifiers.
export const MODELS = Object.freeze([
  Object.freeze({ id: "fixture-fast", label: "模擬モデル・高速" }),
  Object.freeze({ id: "fixture-reasoning", label: "模擬モデル・推論" })
]);
export const HISTORY_KEY = "devmoter.antigravity.fixture.history.v1";
const MAX_ROWS = 30;
const MAX_TEXT = 4096;
const MAX_SERIALIZED = 300000;
const validModel = id => MODELS.some(model => model.id === id);

export function normalizeHistory(value) {
  if (!Array.isArray(value)) return [];
  return value.filter(row => row && validModel(row.model) &&
    typeof row.prompt === "string" && typeof row.reply === "string" &&
    ["completed", "cancelled", "failed"].includes(row.phase) &&
    Number.isFinite(row.at)).slice(-MAX_ROWS).map(row => ({
      model: row.model, prompt: row.prompt.slice(0, MAX_TEXT),
      reply: row.reply.slice(0, MAX_TEXT), phase: row.phase, at: row.at
    }));
}
export function readHistory(storage) {
  try {
    const raw = storage.getItem(HISTORY_KEY);
    if (!raw || raw.length > MAX_SERIALIZED) return [];
    return normalizeHistory(JSON.parse(raw));
  } catch { return []; }
}
export function appendHistory(storage, history, entry) {
  const rows = normalizeHistory([...history, entry]);
  // A storage failure must not pretend the history was persisted.
  try {
    const raw = JSON.stringify(rows);
    if (raw.length > MAX_SERIALIZED) throw new Error("History limit");
    storage.setItem(HISTORY_KEY, raw);
    return { rows, saved: true };
  } catch { return { rows, saved: false }; }
}
export function clearHistory(storage) {
  try { storage.removeItem(HISTORY_KEY); return true; }
  catch { return false; }
}
