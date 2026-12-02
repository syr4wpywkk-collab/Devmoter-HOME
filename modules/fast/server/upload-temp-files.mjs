import { chmod, link, lstat, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";

export const TEMP_UPLOAD_DEFAULT_MAX_AGE_MS = 60 * 60 * 1000;

const UPLOAD_FILE_NAME = /^\d+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-[^/]+$/i;
const UPLOAD_TEMP_PREFIX = ".upload-";
const UPLOAD_TEMP_SUFFIX = ".tmp";

export function isTemporaryUploadName(name) {
  return UPLOAD_FILE_NAME.test(String(name || ""));
}

function isTemporaryWriteName(name) {
  const value = String(name || "");
  return value.startsWith(UPLOAD_TEMP_PREFIX) && value.endsWith(UPLOAD_TEMP_SUFFIX);
}

function assertInsideUploadDirectory(directory, path) {
  const root = resolve(directory);
  const target = resolve(path);
  const rel = relative(root, target);
  if (rel === "" || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) {
    throw new Error("Upload path escapes the temporary upload directory");
  }
  return target;
}

export async function writeTemporaryUploadFile(directory, finalPath, buffer) {
  const target = assertInsideUploadDirectory(directory, finalPath);
  if (!isTemporaryUploadName(basename(target))) throw new Error("Invalid temporary upload filename");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700).catch(() => {});

  const temporaryPath = join(directory, `${UPLOAD_TEMP_PREFIX}${process.pid}-${randomUUID()}${UPLOAD_TEMP_SUFFIX}`);
  try {
    await writeFile(temporaryPath, buffer, { mode: 0o600, flag: "wx" });
    await link(temporaryPath, target);
    await rm(temporaryPath, { force: true });
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => {});
    throw error;
  }
}

export async function removeTemporaryUploadFile(directory, path) {
  const target = assertInsideUploadDirectory(directory, path);
  if (!isTemporaryUploadName(basename(target))) throw new Error("Invalid temporary upload filename");
  await rm(target, { force: true });
}

export async function cleanupTemporaryUploads(
  directory,
  { maxAgeMs = TEMP_UPLOAD_DEFAULT_MAX_AGE_MS, now = Date.now() } = {}
) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return { removed: 0, errors: [] };
    throw error;
  }

  const errors = [];
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    if (!isTemporaryUploadName(entry.name) && !isTemporaryWriteName(entry.name)) continue;

    const path = join(directory, entry.name);
    try {
      const info = await lstat(path);
      if (now - info.mtimeMs < maxAgeMs) continue;
      await rm(path, { force: true });
      removed += 1;
    } catch (error) {
      errors.push(error);
    }
  }
  return { removed, errors };
}
