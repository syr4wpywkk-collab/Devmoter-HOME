const BACKEND_UPLOAD_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function operationId() {
  return globalThis.crypto?.randomUUID?.() ??
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

export function discardBackendUpload(uploadId) {
  const id = String(uploadId || "");
  if (!BACKEND_UPLOAD_ID_PATTERN.test(id)) return false;
  try {
    void fetch(`/api/codex/upload/${encodeURIComponent(id)}`, {
      method: "DELETE",
      headers: { "x-pocket-operation-id": operationId() }
    }).catch(() => {});
    return true;
  } catch {
    return false;
  }
}
