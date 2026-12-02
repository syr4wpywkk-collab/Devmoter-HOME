import { chmod, lstat, mkdir, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { readHandle, withOpenFile, writeFileNoFollow } from "./safe-file.mjs";

const ALLOWED_IMAGE_TYPES = new Map([
  ["image/jpeg", ".jpg"],
  ["image/png", ".png"],
  ["image/webp", ".webp"],
  ["image/gif", ".gif"]
]);

export const API_ATTACHMENT_MAX_BYTES = 15 * 1024 * 1024;
export const API_ATTACHMENT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const API_ATTACHMENT_MAX_ENTRIES = 128;
export const API_ATTACHMENT_MAX_TOTAL_BYTES = 256 * 1024 * 1024;
export const API_ATTACHMENT_ORPHAN_GRACE_MS = 5 * 60 * 1000;

const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;


function safeDisplayName(value) {
  return String(value || "image")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[\\/]+/g, "_")
    .slice(0, 160) || "image";
}

function assertId(value) {
  const id = String(value || "");
  if (!ID_PATTERN.test(id)) throw new Error("Invalid attachment id");
  return id;
}

function assertPositiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`Invalid attachment ${name}`);
}

function managedFileKind(name) {
  const suffixes = [
    [".json.tmp", "metadataTemp", null],
    [".json", "metadata", null]
  ];
  for (const extension of ALLOWED_IMAGE_TYPES.values()) {
    suffixes.push([`${extension}.tmp`, "imageTemp", extension], [extension, "image", extension]);
  }

  for (const [suffix, kind, extension] of suffixes) {
    if (!name.endsWith(suffix)) continue;
    const id = name.slice(0, -suffix.length);
    if (ID_PATTERN.test(id)) return { id, kind, extension };
  }
  return null;
}

export function createMultiApiAttachmentStore({
  directory,
  maxBytes = API_ATTACHMENT_MAX_BYTES,
  maxAgeMs = API_ATTACHMENT_MAX_AGE_MS,
  maxEntries = API_ATTACHMENT_MAX_ENTRIES,
  maxTotalBytes = API_ATTACHMENT_MAX_TOTAL_BYTES,
  orphanGraceMs = API_ATTACHMENT_ORPHAN_GRACE_MS,
  now = Date.now,
  writeFileImpl = writeFileNoFollow
} = {}) {
  if (!directory) throw new Error("attachment directory is required");
  assertPositiveInteger(maxBytes, "size limit");
  assertPositiveInteger(maxAgeMs, "retention limit");
  assertPositiveInteger(maxEntries, "entry limit");
  assertPositiveInteger(maxTotalBytes, "total size limit");
  if (maxTotalBytes < maxBytes) throw new Error("Attachment total size limit is smaller than the file size limit");
  if (!Number.isFinite(orphanGraceMs) || orphanGraceMs < 0) throw new Error("Invalid attachment orphan grace period");

  async function ensureDirectory() {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700).catch(() => {});
  }

  function paths(id, extension) {
    return {
      image: join(directory, `${id}${extension}`),
      imageTemp: join(directory, `${id}${extension}.tmp`),
      metadata: join(directory, `${id}.json`),
      metadataTemp: join(directory, `${id}.json.tmp`)
    };
  }

  function allPaths(id) {
    const names = [`${id}.json`, `${id}.json.tmp`];
    for (const extension of ALLOWED_IMAGE_TYPES.values()) {
      names.push(`${id}${extension}`, `${id}${extension}.tmp`);
    }
    return names.map(name => join(directory, name));
  }

  async function removePaths(pathsToRemove) {
    let failure = null;
    for (const path of pathsToRemove) {
      try {
        await rm(path, { force: true });
      } catch (error) {
        failure ||= error;
      }
    }
    if (failure) throw failure;
  }

  function validateRecord(record, id) {
    if (record?.id !== id || !ALLOWED_IMAGE_TYPES.has(record?.mime)) {
      throw new Error("Invalid attachment metadata");
    }
    const expectedExtension = ALLOWED_IMAGE_TYPES.get(record.mime);
    if (record.extension !== expectedExtension) throw new Error("Invalid attachment extension");
    if (!Number.isSafeInteger(record.size) || record.size <= 0 || record.size > maxBytes) {
      throw new Error("Invalid attachment size");
    }
    if (!Number.isFinite(record.createdAt) || record.createdAt <= 0) {
      throw new Error("Invalid attachment timestamp");
    }
    if (record.expiresAt != null && !Number.isFinite(record.expiresAt)) {
      throw new Error("Invalid attachment expiration");
    }
    return record;
  }
  async function readMetadata(path) {
    const text = await withOpenFile(path, { noFollow: true }, async (handle, info) => {
      if (!info.isFile() || info.size > 4096) throw new Error("Invalid attachment metadata");
      return readHandle(handle, 4096, "utf8");
    });
    return JSON.parse(text);
  }

  function expired(record) {
    return now() - Number(record.createdAt) > maxAgeMs;
  }

  async function remove(idValue) {
    const id = assertId(idValue);
    await removePaths(allPaths(id));
    return { ok: true };
  }

  async function cleanup() {
    await ensureDirectory();
    const entries = await readdir(directory, { withFileTypes: true });
    const groups = new Map();
    let scanned = 0;
    let removed = 0;

    for (const entry of entries) {
      const managed = managedFileKind(entry.name);
      if (!managed || (!entry.isFile() && !entry.isSymbolicLink())) continue;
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
        await rm(path, { force: true });
        removed += 1;
        continue;
      }
      const key = managed.id;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({
        path,
        kind: managed.kind,
        extension: managed.extension,
        size: info.size,
        mtimeMs: info.mtimeMs
      });
    }

    const retained = [];
    const nowValue = now();

    for (const [id, files] of groups) {
      const remainingFiles = [];
      for (const file of files) {
        if (file.kind.endsWith("Temp") && nowValue - file.mtimeMs >= orphanGraceMs) {
          await rm(file.path, { force: true });
          removed += 1;
        } else {
          remainingFiles.push(file);
        }
      }
      files.length = 0;
      files.push(...remainingFiles);
      if (!files.length) continue;

      const metadata = files.find(file => file.kind === "metadata");
      if (!metadata) {
        if (files.every(file => nowValue - file.mtimeMs >= orphanGraceMs)) {
          await remove(id);
          removed += 1;
        }
        continue;
      }

      let record = null;
      let valid = true;
      try {
        record = validateRecord(await readMetadata(metadata.path), id);
      } catch {
        valid = false;
      }

      const expectedExtension = record ? ALLOWED_IMAGE_TYPES.get(record.mime) : null;
      const image = valid
        ? files.find(file => file.kind === "image" && file.extension === expectedExtension)
        : null;
      if (valid && (!image || image.size !== record.size || expired(record))) valid = false;

      if (!valid) {
        await remove(id);
        removed += 1;
        continue;
      }

      for (const file of files) {
        if (file === metadata || file === image) continue;
        await rm(file.path, { force: true });
        removed += 1;
      }
      retained.push({ id, createdAt: Number(record.createdAt), bytes: record.size });
    }

    retained.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    let totalBytes = retained.reduce((total, item) => total + item.bytes, 0);
    while (retained.length && (retained.length > maxEntries || totalBytes > maxTotalBytes)) {
      const oldest = retained.shift();
      await remove(oldest.id);
      totalBytes -= oldest.bytes;
      removed += 1;
    }

    return { scanned, removed, remaining: retained.length, bytes: totalBytes };
  }

  async function save({ name, mime, buffer }) {
    const normalizedMime = String(mime || "").split(";", 1)[0].trim().toLowerCase();
    const extension = ALLOWED_IMAGE_TYPES.get(normalizedMime);
    if (!extension) throw new Error("Only JPEG, PNG, WebP, and GIF images are supported");
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new Error("Image is empty");
    if (buffer.length > maxBytes) throw new Error("Image is larger than 15MB");

    await ensureDirectory();
    const id = randomUUID();
    const createdAt = now();
    const record = {
      id,
      name: safeDisplayName(name),
      mime: normalizedMime,
      size: buffer.length,
      extension,
      createdAt,
      expiresAt: createdAt + maxAgeMs
    };
    const target = paths(id, extension);

    try {
      await writeFileImpl(target.imageTemp, buffer, { mode: 0o600 });
      await writeFileImpl(target.metadataTemp, JSON.stringify(record), { mode: 0o600 });
      await rename(target.imageTemp, target.image);
      await rename(target.metadataTemp, target.metadata);
    } catch (error) {
      await remove(id).catch(() => {});
      throw error;
    }

    try {
      await cleanup();
    } catch (error) {
      await remove(id).catch(() => {});
      throw error;
    }

    return {
      id: record.id,
      name: record.name,
      mime: record.mime,
      size: record.size,
      createdAt: record.createdAt
    };
  }

  async function read(idValue) {
    const id = assertId(idValue);
    await ensureDirectory();
    const metadataPath = join(directory, `${id}.json`);
    let record;
    try {
      record = validateRecord(await readMetadata(metadataPath), id);
    } catch (error) {
      if (error?.code !== "ENOENT") await remove(id).catch(() => {});
      throw error instanceof Error ? error : new Error("Invalid attachment metadata");
    }

    if (expired(record)) {
      await remove(id).catch(() => {});
      throw new Error("Attachment is unavailable or expired");
    }

    const imagePath = join(directory, `${id}${record.extension}`);
    let loaded;
    try {
      loaded = await withOpenFile(imagePath, { noFollow: true }, async (handle, info) => {
        if (!info.isFile() || info.size <= 0 || info.size > maxBytes) {
          throw new Error("Invalid attachment file");
        }
        return { size: info.size, buffer: await readHandle(handle, maxBytes) };
      });
    } catch (error) {
      await remove(id).catch(() => {});
      throw error;
    }

    if (loaded.size !== record.size) {
      await remove(id).catch(() => {});
      throw new Error("Invalid attachment file");
    }

    return {
      id,
      name: safeDisplayName(record.name),
      mime: record.mime,
      size: loaded.size,
      createdAt: Number(record.createdAt) || 0,
      buffer: loaded.buffer
    };
  }

  return { save, read, remove, cleanup, directory };
}
