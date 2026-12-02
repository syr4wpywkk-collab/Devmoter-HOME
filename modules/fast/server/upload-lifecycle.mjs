import { lstat, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

export const BACKEND_UPLOAD_TTL_MS = 60 * 60 * 1000;
export const BACKEND_UPLOAD_MAX_ENTRIES = 500;
export const BACKEND_UPLOAD_MAX_TOTAL_BYTES = 512 * 1024 * 1024;
export const BACKEND_UPLOAD_TEMP_GRACE_MS = 10 * 60 * 1000;

const UUID_PATTERN = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const UPLOAD_NAME_PATTERN = new RegExp(`^(\\d+)-(${UUID_PATTERN})-([a-zA-Z0-9_-][a-zA-Z0-9._-]{0,119})$`, "i");
const UPLOAD_TEMP_NAME_PATTERN = new RegExp(`^\\.devmoter-upload-(${UUID_PATTERN})\\.tmp$`, "i");

function assertPositiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`Invalid upload ${name}`);
}

export function parseBackendUploadName(name) {
  const match = UPLOAD_NAME_PATTERN.exec(String(name || ""));
  if (!match) return null;
  const createdAt = Number(match[1]);
  if (!Number.isSafeInteger(createdAt) || createdAt <= 0) return null;
  return { createdAt, uploadFileId: match[2], safeName: match[3] };
}

export async function sweepBackendUploadDirectory(directory, {
  ttlMs = BACKEND_UPLOAD_TTL_MS,
  maxEntries = BACKEND_UPLOAD_MAX_ENTRIES,
  maxTotalBytes = BACKEND_UPLOAD_MAX_TOTAL_BYTES,
  now = Date.now
} = {}) {
  if (!directory) throw new Error("upload directory is required");
  assertPositiveInteger(ttlMs, "retention limit");
  assertPositiveInteger(maxEntries, "entry limit");
  assertPositiveInteger(maxTotalBytes, "total size limit");

  await mkdir(directory, { recursive: true, mode: 0o700 });

  const entries = await readdir(directory, { withFileTypes: true });
  const retained = [];
  let scanned = 0;
  let ignored = 0;
  let removed = 0;
  let totalBytes = 0;

  async function removeUpload(path) {
    try {
      await rm(path, { force: true });
      removed += 1;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }

  for (const entry of entries) {
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    const isTemporary = UPLOAD_TEMP_NAME_PATTERN.test(entry.name);
    const parsed = isTemporary ? null : parseBackendUploadName(entry.name);
    if (!isTemporary && !parsed) {
      ignored += 1;
      continue;
    }
    scanned += 1;
    const path = join(directory, entry.name);
    let info;
    try {
      info = await lstat(path);
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }

    if (!info.isFile()) {
      await removeUpload(path);
      continue;
    }

    if (isTemporary) {
      if (now() - info.mtimeMs > BACKEND_UPLOAD_TEMP_GRACE_MS) await removeUpload(path);
      continue;
    }

    const ageMs = now() - parsed.createdAt;
    if (ageMs > ttlMs) {
      await removeUpload(path);
      continue;
    }

    retained.push({ path, createdAt: parsed.createdAt, size: info.size });
    totalBytes += info.size;
  }

  retained.sort((a, b) => a.createdAt - b.createdAt || a.path.localeCompare(b.path));
  while (retained.length && (retained.length > maxEntries || totalBytes > maxTotalBytes)) {
    const oldest = retained.shift();
    await removeUpload(oldest.path);
    totalBytes -= oldest.size;
  }

  return {
    scanned,
    ignored,
    removed,
    remaining: retained.length,
    bytes: totalBytes
  };
}
