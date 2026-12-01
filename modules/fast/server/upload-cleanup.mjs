import { chmod, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

const UUID_PATTERN = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const UPLOAD_FILE_PATTERN = new RegExp(`^(\\d{10,20})-${UUID_PATTERN}-.+$`, "i");

export async function cleanupExpiredUploads(directory, { ttlMs, now = Date.now() } = {}) {
  if (!directory) throw new Error("upload directory is required");
  if (!Number.isFinite(ttlMs) || ttlMs < 0) throw new Error("upload ttl must be a non-negative number");

  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return { removed: [], scanned: 0 };
    throw error;
  }

  await chmod(directory, 0o700).catch(() => {});
  const removed = [];
  let scanned = 0;
  for (const entry of entries) {
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    const match = UPLOAD_FILE_PATTERN.exec(entry.name);
    if (!match) continue;
    scanned += 1;
    const createdAt = Number(match[1]);
    if (!Number.isSafeInteger(createdAt) || createdAt > now) continue;
    if (now - createdAt <= ttlMs) continue;
    await rm(join(directory, entry.name), { force: true });
    removed.push(entry.name);
  }
  return { removed, scanned };
}
