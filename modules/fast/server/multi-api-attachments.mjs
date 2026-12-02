import { chmod, lstat, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { readHandle, withOpenFile } from "./safe-file.mjs";

const ALLOWED_IMAGE_TYPES = new Map([
  ["image/jpeg", ".jpg"],
  ["image/png", ".png"],
  ["image/webp", ".webp"],
  ["image/gif", ".gif"]
]);

const IMAGE_FILE_EXTENSIONS = [...new Set(ALLOWED_IMAGE_TYPES.values())];
const UUID_PATTERN = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const ID_PATTERN = new RegExp(`^${UUID_PATTERN}$`, "i");
const ARTIFACT_PATTERN = new RegExp(`^(${UUID_PATTERN})(\\.(?:json|jpg|png|webp|gif))(\\.tmp)?$`, "i");
const INCOMPLETE_GRACE_MS = 10 * 60 * 1000;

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

function artifactInfo(name) {
  const match = ARTIFACT_PATTERN.exec(name);
  if (!match) return null;
  const suffix = match[2].toLowerCase();
  return {
    id: match[1],
    suffix,
    temporary: Boolean(match[3]),
    metadata: suffix === ".json"
  };
}

function validMetadata(record, id) {
  const expectedExtension = ALLOWED_IMAGE_TYPES.get(record?.mime);
  return record?.id === id &&
    Boolean(expectedExtension) &&
    record.extension === expectedExtension &&
    Number.isSafeInteger(record.createdAt) &&
    Number.isSafeInteger(record.size) &&
    record.size > 0;
}

async function readMetadata(path) {
  const text = await withOpenFile(path, { noFollow: true }, async (handle, info) => {
    if (!info.isFile() || info.size > 4096) throw new Error("Invalid attachment metadata");
    return readHandle(handle, 4096, "utf8");
  });
  return JSON.parse(text);
}

export function createMultiApiAttachmentStore({
  directory,
  maxBytes = 15 * 1024 * 1024,
  maxAgeMs = 24 * 60 * 60 * 1000
} = {}) {
  if (!directory) throw new Error("attachment directory is required");
  const incompleteGraceMs = Math.min(maxAgeMs, INCOMPLETE_GRACE_MS);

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
    const temporaryImage = `${target.image}.tmp`;
    const temporaryMetadata = `${target.metadata}.tmp`;
    let imageCommitted = false;

    try {
      await writeFile(temporaryImage, buffer, { mode: 0o600 });
      await chmod(temporaryImage, 0o600).catch(() => {});
      await writeFile(temporaryMetadata, JSON.stringify(record), { mode: 0o600 });
      await chmod(temporaryMetadata, 0o600).catch(() => {});
      await rename(temporaryImage, target.image);
      imageCommitted = true;
      await rename(temporaryMetadata, target.metadata);
    } catch (error) {
      await rm(temporaryImage, { force: true }).catch(() => {});
      await rm(temporaryMetadata, { force: true }).catch(() => {});
      if (imageCommitted) await rm(target.image, { force: true }).catch(() => {});
      throw error;
    }

    await rm(temporaryImage, { force: true }).catch(() => {});
    await rm(temporaryMetadata, { force: true }).catch(() => {});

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
    const record = await readMetadata(metadataPath);

    if (!validMetadata(record, id)) {
      throw new Error("Invalid attachment metadata");
    }
    if (Date.now() - Number(record.createdAt) > maxAgeMs) {
      await remove(id);
      throw new Error("Attachment expired");
    }

    const expectedExtension = ALLOWED_IMAGE_TYPES.get(record.mime);
    const imagePath = join(directory, `${id}${expectedExtension}`);
    const { size, buffer } = await withOpenFile(imagePath, { noFollow: true }, async (handle, info) => {
      if (!info.isFile() || info.size <= 0 || info.size > maxBytes || info.size !== Number(record.size)) {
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
    const names = [`${id}.json`, `${id}.json.tmp`];
    for (const extension of IMAGE_FILE_EXTENSIONS) {
      names.push(`${id}${extension}`, `${id}${extension}.tmp`);
    }
    await Promise.all(names.map(name => rm(join(directory, name), { force: true })));
    return { ok: true };
  }

  async function cleanup() {
    await ensureDirectory();
    const entries = await readdir(directory, { withFileTypes: true });
    const now = Date.now();
    const artifacts = new Map();

    for (const entry of entries) {
      const artifact = artifactInfo(entry.name);
      if (!artifact) continue;
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      if (!artifacts.has(artifact.id)) artifacts.set(artifact.id, []);
      artifacts.get(artifact.id).push({ ...artifact, entry });
    }

    const removeIds = new Set();
    for (const [id, items] of artifacts) {
      const metadata = items.find(item => item.metadata && !item.temporary);
      let metadataState = "missing";
      let record = null;
      if (metadata) {
        try {
          record = await readMetadata(join(directory, metadata.entry.name));
          if (!validMetadata(record, id)) metadataState = "invalid";
          else if (now - Number(record.createdAt) > maxAgeMs) metadataState = "expired";
          else metadataState = "valid";
        } catch {
          metadataState = "invalid";
        }
      }

      if (metadataState === "invalid" || metadataState === "expired") {
        removeIds.add(id);
        continue;
      }
      if (metadataState === "valid") {
        const image = items.find(item => !item.metadata && !item.temporary && item.suffix === record.extension);
        let imageValid = false;
        if (image) {
          try {
            const info = await lstat(join(directory, image.entry.name));
            imageValid = info.isFile() && info.size === record.size;
          } catch {
            imageValid = false;
          }
        }
        if (!imageValid) {
          removeIds.add(id);
          continue;
        }
        await Promise.all(items
          .filter(item => item.temporary)
          .map(item => rm(join(directory, item.entry.name), { force: true })));
        continue;
      }

      let incompleteExpired = true;
      for (const item of items) {
        try {
          const info = await lstat(join(directory, item.entry.name));
          if (now - info.mtimeMs <= incompleteGraceMs) {
            incompleteExpired = false;
            break;
          }
        } catch {
          incompleteExpired = false;
          break;
        }
      }
      if (incompleteExpired) removeIds.add(id);
    }

    for (const id of removeIds) {
      await remove(id);
    }
  }

  return { save, read, remove, cleanup, directory };
}
