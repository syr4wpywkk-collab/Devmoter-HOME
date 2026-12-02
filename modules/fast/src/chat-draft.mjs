// Unsent composer text, kept per provider and per project so a draft typed
// for one never appears in (or is sent from) another. Drafts are only ever
// written back into the input: nothing here sends a message.
export const CHAT_DRAFT_PREFIX = "devmoter-chat-draft:v1:";
export const CHAT_DRAFT_MAX_CHARS = 20000;
export const CHAT_DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
export const CHAT_DRAFT_PROVIDERS = Object.freeze(["codex", "opencode", "api-chat", "deepseek-chat", "qwen"]);
export const CHAT_DRAFT_LOGOUT_GENERATION_KEY = "devmoter-chat-draft-logout-generation:v1";

const CHAT_DRAFT_LOGOUT_OBSERVED_KEY = "devmoter-chat-draft-logout-observed:v1";
const NO_PROJECT = "_";

export function chatDraftKey(provider, projectId) {
  if (!CHAT_DRAFT_PROVIDERS.includes(provider)) throw new TypeError("Unknown chat draft provider");
  const project = typeof projectId === "string" && projectId ? projectId : NO_PROJECT;
  return CHAT_DRAFT_PREFIX + provider + ":" + encodeURIComponent(project);
}

function storageKeys(storage) {
  try {
    if (!storage || typeof storage.key !== "function" || !Number.isInteger(storage.length) || storage.length < 0) return [];
    const keys = [];
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (typeof key === "string") keys.push(key);
    }
    return keys;
  } catch {
    return [];
  }
}

function removeKey(storage, key) {
  try {
    storage?.removeItem(key);
  } catch {}
}

function encodeDraft(text, now) {
  return JSON.stringify({
    v: 1,
    updatedAt: now,
    expiresAt: now + CHAT_DRAFT_TTL_MS,
    text
  });
}

function parseDraftEnvelope(value) {
  if (typeof value !== "string" || !value.startsWith("{")) return { type: "legacy" };
  try {
    const parsed = JSON.parse(value);
    if (
      parsed?.v === 1 &&
      typeof parsed.text === "string" &&
      Number.isFinite(parsed.expiresAt)
    ) return { type: "envelope", envelope: parsed };
  } catch {}
  return { type: "invalid" };
}

function decodeDraft(storage, key, value, now) {
  if (typeof value !== "string") return { valid: false, text: "" };
  const parsed = parseDraftEnvelope(value);
  if (parsed.type === "invalid") {
    removeKey(storage, key);
    return { valid: false, text: "" };
  }
  if (parsed.type === "legacy") {
    if (value.length > CHAT_DRAFT_MAX_CHARS) {
      removeKey(storage, key);
      return { valid: false, text: "" };
    }
    try {
      storage?.setItem(key, encodeDraft(value, now));
    } catch {}
    return { valid: true, text: value };
  }

  const envelope = parsed.envelope;
  if (envelope.expiresAt <= now || envelope.text.length > CHAT_DRAFT_MAX_CHARS) {
    removeKey(storage, key);
    return { valid: false, text: "" };
  }
  return { valid: true, text: envelope.text };
}

export function readChatDraft(storage, provider, projectId, now = Date.now()) {
  try {
    const key = chatDraftKey(provider, projectId);
    const decoded = decodeDraft(storage, key, storage?.getItem(key), now);
    return decoded.valid ? decoded.text : "";
  } catch {
    return "";
  }
}

// Returns false when nothing is stored. An oversized draft is dropped instead
// of truncated, so a partial prompt is never restored as if it were complete.
export function writeChatDraft(storage, provider, projectId, text, now = Date.now()) {
  try {
    const key = chatDraftKey(provider, projectId);
    if (typeof text !== "string" || !text.trim() || text.length > CHAT_DRAFT_MAX_CHARS) {
      storage?.removeItem(key);
      return false;
    }
    storage.setItem(key, encodeDraft(text, now));
    return true;
  } catch {
    return false;
  }
}

export function pruneChatDrafts(storage, now = Date.now()) {
  let removed = 0;
  for (const key of storageKeys(storage)) {
    if (!key.startsWith(CHAT_DRAFT_PREFIX)) continue;
    let value = null;
    try {
      value = storage.getItem(key);
    } catch {
      continue;
    }
    const decoded = decodeDraft(storage, key, value, now);
    if (!decoded.valid) removed += 1;
  }
  return removed;
}

export function clearChatDrafts(storage) {
  let removed = 0;
  for (const key of storageKeys(storage)) {
    if (!key.startsWith(CHAT_DRAFT_PREFIX)) continue;
    try {
      storage.removeItem(key);
      removed += 1;
    } catch {}
  }
  return removed;
}

export function syncChatDraftLogout(storage, logoutStorage) {
  try {
    const generation = Number(logoutStorage?.getItem(CHAT_DRAFT_LOGOUT_GENERATION_KEY) || 0);
    if (!Number.isFinite(generation) || generation <= 0) return false;
    const observed = Number(storage?.getItem(CHAT_DRAFT_LOGOUT_OBSERVED_KEY) || 0);
    if (generation <= observed) return false;
    clearChatDrafts(storage);
    storage?.setItem(CHAT_DRAFT_LOGOUT_OBSERVED_KEY, String(generation));
    return true;
  } catch {
    return false;
  }
}

export function markChatDraftsLoggedOut(storage, logoutStorage, now = Date.now()) {
  clearChatDrafts(storage);
  try {
    const previous = Number(logoutStorage?.getItem(CHAT_DRAFT_LOGOUT_GENERATION_KEY) || 0);
    const generation = Math.max(Number(now) || 1, (Number.isFinite(previous) ? previous : 0) + 1);
    logoutStorage?.setItem(CHAT_DRAFT_LOGOUT_GENERATION_KEY, String(generation));
    storage?.setItem(CHAT_DRAFT_LOGOUT_OBSERVED_KEY, String(generation));
    return true;
  } catch {
    return false;
  }
}

export function installChatDraftLogoutSync(storage, logoutStorage, targetWindow, onClear) {
  const sync = () => {
    const cleared = syncChatDraftLogout(storage, logoutStorage);
    if (cleared) onClear?.();
    return cleared;
  };
  sync();
  if (targetWindow?.addEventListener) {
    targetWindow.addEventListener("storage", event => {
      if (event?.key === CHAT_DRAFT_LOGOUT_GENERATION_KEY) sync();
    });
    targetWindow.addEventListener("focus", sync);
  }
  return sync;
}

function defaultLogoutStorage(view) {
  try {
    return view?.localStorage ?? globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function createChatDraftBinding({
  provider,
  input,
  storage,
  getProjectId,
  takeExtras,
  restoreExtras,
  onRestore,
  logoutStorage
}) {
  const project = () => {
    try {
      return String(getProjectId() || "");
    } catch {
      return "";
    }
  };
  // Attachments and context references are not persisted; they stay in memory
  // with the project they were added for.
  const extras = new Map();
  let boundProject = project();
  const view = input.ownerDocument?.defaultView;
  const draftLogoutStorage = logoutStorage === undefined ? defaultLogoutStorage(view) : logoutStorage;
  pruneChatDrafts(storage);
  installChatDraftLogoutSync(storage, draftLogoutStorage, view, () => {
    input.value = "";
  });

  function capture() {
    writeChatDraft(storage, provider, boundProject, input.value);
  }

  function sync() {
    const next = project();
    if (next === boundProject) return false;
    capture();
    if (takeExtras) extras.set(boundProject, takeExtras());
    boundProject = next;
    input.value = readChatDraft(storage, provider, next);
    if (restoreExtras) restoreExtras(extras.get(next));
    extras.delete(next);
    onRestore?.();
    return true;
  }

  const restored = readChatDraft(storage, provider, boundProject);
  if (restored && !input.value) {
    input.value = restored;
    onRestore?.();
  }

  input.addEventListener("input", capture);
  input.addEventListener("blur", capture);
  input.addEventListener("focus", sync);
  // Voice input and command expansion set the value without an input event.
  input.ownerDocument?.defaultView?.addEventListener("pagehide", capture);

  return { capture, sync };
}
