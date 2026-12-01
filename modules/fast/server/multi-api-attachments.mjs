import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { readHandle, withOpenFile } from "./safe-file.mjs";

const ALLOWED_IMAGE_TYPES = new Map([
  ["image/jpeg", ".jpg"],
  ["image/png", ".png"],
  ["image/webp", ".webp"],
  ["image/gif", ".gif"]
]);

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

export function createMultiApiAttachmentStore({
  directory,
  maxBytes = 15 * 1024 * 1024,
  maxAgeMs = 24 * 60 * 60 * 1000
} = {}) {
  if (!directory) throw new Error("attachment directory is required");

  async function ensureDirectory() {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700).catch(() => {});
  }

  function paths(id, extension) {
    return {
      image: join(directory, `${id}${extension}`),
      metadata: join(directory, `${id}.json`)
    };
  }

  async function save({ name, mime, buffer }) {
    const normalizedMime = String(mime || "").split(";", 1)[0].trim().toLowerCase();
    const extension = ALLOWED_IMAGE_TYPES.get(normalizedMime);
    if (!extension) throw new Error("Only JPEG, PNG, WebP, and GIF images are supported");
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new Error("Image is empty");
    if (buffer.length > maxBytes) throw new Error("Image is larger than 15MB");

    await ensureDirectory();
    const id = randomUUID();
    const createdAt = Date.now();
    const record = {
      id,
      name: safeDisplayName(name),
      mime: normalizedMime,
      size: buffer.length,
      extension,
      createdAt
    };
    const target = paths(id, extension);
    const temporaryImage = join(directory, `.${id}${extension}.${process.pid}.${randomUUID()}.tmp`);
    const temporaryMetadata = join(directory, `.${id}.json.${process.pid}.${randomUUID()}.tmp`);

    try {
      await writeFile(temporaryImage, buffer, { mode: 0o600, flag: "wx" });
      await rename(temporaryImage, target.image);
      await writeFile(temporaryMetadata, JSON.stringify(record), { mode: 0o600, flag: "wx" });
      await rename(temporaryMetadata, target.metadata);
    } catch (error) {
      await rm(temporaryImage, { force: true }).catch(() => {});
      await rm(temporaryMetadata, { force: true }).catch(() => {});
      await rm(target.image, { force: true }).catch(() => {});
      throw error;
    }
    await chmod(target.image, 0o600).catch(() => {});
    await chmod(target.metadata, 0o600).catch(() => {});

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
    const record = JSON.parse(await readFile(metadataPath, "utf8"));

    if (record?.id !== id || !ALLOWED_IMAGE_TYPES.has(record?.mime)) {
      throw new Error("Invalid attachment metadata");
    }
    const expectedExtension = ALLOWED_IMAGE_TYPES.get(record.mime);
    if (record.extension !== expectedExtension) throw new Error("Invalid attachment extension");

    const imagePath = join(directory, `${id}${expectedExtension}`);
    const { size, buffer } = await withOpenFile(imagePath, { noFollow: true }, async (handle, info) => {
      if (!info.isFile() || info.size <= 0 || info.size > maxBytes) {
        throw new Error("Invalid attachment file");
      }
      return { size: info.size, buffer: await readHandle(handle, maxBytes) };
    });

    return {
      id,
      name: safeDisplayName(record.name),
      mime: record.mime,
      size,
      createdAt: Number(record.createdAt) || 0,
      buffer
    };
  }

  async function remove(idValue) {
    const id = assertId(idValue);
    for (const extension of ALLOWED_IMAGE_TYPES.values()) {
      await rm(join(directory, `${id}${extension}`), { force: true });
    }
    await rm(join(directory, `${id}.json`), { force: true });
    return { ok: true };
  }

  async function cleanup() {
    await ensureDirectory();
    const { readdir } = await import("node:fs/promises");
    const entries = await readdir(directory, { withFileTypes: true });
    const files = new Set(entries.filter(entry => entry.isFile()).map(entry => entry.name));
    const now = Date.now();
    const incompleteGraceMs = Math.min(5 * 60 * 1000, maxAgeMs);
    const valid = new Map();

    async function ageOf(name) {
      try {
        return now - (await stat(join(directory, name))).mtimeMs;
      } catch {
        return -1;
      }
    }

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const id = entry.name.slice(0, 36);
      if (!ID_PATTERN.test(id) || entry.name !== `${id}.json`) continue;

      let record = null;
      try {
        record = JSON.parse(await readFile(join(directory, entry.name), "utf8"));
      } catch {
        record = null;
      }
      const expectedExtension = ALLOWED_IMAGE_TYPES.get(record?.mime);
      const wellFormed = record?.id === id && expectedExtension && record.extension === expectedExtension;
      if (!wellFormed) {
        if (await ageOf(entry.name) >= incompleteGraceMs) {
          await rm(join(directory, entry.name), { force: true }).catch(() => {});
        }
        continue;
      }
      if (now - Number(record.createdAt || 0) > maxAgeMs) {
        await remove(id).catch(() => {});
        continue;
      }
      valid.set(id, { ...record, extension: expectedExtension, metadataName: entry.name });
    }

    for (const [id, record] of [...valid]) {
      const imageName = `${id}${record.extension}`;
      if (!files.has(imageName) && await ageOf(record.metadataName) >= incompleteGraceMs) {
        await remove(id).catch(() => {});
        valid.delete(id);
      }
    }

    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const id = entry.name.slice(0, 36);
      if (!ID_PATTERN.test(id)) continue;
      if (entry.name.endsWith(".json")) continue;
      const extension = entry.name.slice(36);
      const record = valid.get(id);
      if (record && entry.name === `${id}${record.extension}`) continue;
      if (![...ALLOWED_IMAGE_TYPES.values()].includes(extension)) continue;
      if (await ageOf(entry.name) >= incompleteGraceMs) {
        await rm(join(directory, entry.name), { force: true }).catch(() => {});
      }
    }

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".tmp")) continue;
      if (await ageOf(entry.name) >= incompleteGraceMs) {
        await rm(join(directory, entry.name), { force: true }).catch(() => {});
      }
    }
  }

  return { save, read, remove, cleanup, directory };
}
