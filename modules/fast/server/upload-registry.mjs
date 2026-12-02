import { randomUUID } from "node:crypto";

export const UPLOAD_REGISTRY_TTL_MS = 60 * 60 * 1000;
export const UPLOAD_TTL_MS = UPLOAD_REGISTRY_TTL_MS;
export const UPLOAD_REGISTRY_MAX_ENTRIES = 500;

export function createUploadRegistry({ ttlMs = UPLOAD_REGISTRY_TTL_MS, maxEntries = UPLOAD_REGISTRY_MAX_ENTRIES } = {}) {
  const entries = new Map();

  function sweep(now = Date.now()) {
    for (const [id, entry] of entries) {
      if (now - entry.createdAt > ttlMs) entries.delete(id);
    }
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value;
      if (!oldest) break;
      entries.delete(oldest);
    }
  }

  return {
    add(metadata) {
      sweep();
      const id = randomUUID();
      entries.set(id, { ...metadata, createdAt: Date.now() });
      sweep();
      return id;
    },
    get(id) {
      sweep();
      const entry = entries.get(String(id || ""));
      if (!entry) throw new Error("Attachment is unavailable or expired");
      return { ...entry };
    },
    remove(id) {
      entries.delete(String(id || ""));
    }
  };
}
