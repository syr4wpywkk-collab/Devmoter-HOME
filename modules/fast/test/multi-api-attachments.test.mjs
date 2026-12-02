import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createMultiApiAttachmentStore } from "../server/multi-api-attachments.mjs";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

async function withTempDir(run) {
  const directory = await mkdtemp(join(tmpdir(), "devmoter-attachment-store-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("attachment save is private and explicit delete removes both payload and metadata", async () => withTempDir(async directory => {
  const store = createMultiApiAttachmentStore({ directory });
  const saved = await store.save({ name: "../camera/photo.png", mime: "image/png", buffer: PNG });

  const entries = await readdir(directory);
  assert.deepEqual(entries.sort(), [`${saved.id}.json`, `${saved.id}.png`].sort());
  assert.equal(entries.some(name => name.endsWith(".tmp")), false);
  for (const entry of entries) {
    assert.equal((await stat(join(directory, entry))).mode & 0o777, 0o600);
  }
  assert.equal((await stat(directory)).mode & 0o777, 0o700);

  const loaded = await store.read(saved.id);
  assert.deepEqual(loaded.buffer, PNG);
  await store.remove(saved.id);
  assert.deepEqual(await readdir(directory), []);
}));

test("explicit delete removes image bytes even when metadata is missing or corrupted", async () => {
  for (const mode of ["missing", "corrupt"]) {
    await withTempDir(async directory => {
      const store = createMultiApiAttachmentStore({ directory });
      const saved = await store.save({ name: "photo.png", mime: "image/png", buffer: PNG });
      const metadataPath = join(directory, `${saved.id}.json`);
      if (mode === "missing") await rm(metadataPath);
      else await writeFile(metadataPath, "not-json", "utf8");

      await store.remove(saved.id);
      assert.deepEqual(await readdir(directory), [], `${mode} metadata must not strand image bytes`);
    });
  }
});

test("attachment reads reject metadata symlinks without touching the target file", async () => withTempDir(async directory => {
  const store = createMultiApiAttachmentStore({ directory });
  const saved = await store.save({ name: "photo.png", mime: "image/png", buffer: PNG });
  const metadataPath = join(directory, `${saved.id}.json`);
  const operatorMetadata = join(directory, "operator-metadata.json");
  const originalMetadata = await readFile(metadataPath, "utf8");
  await rm(metadataPath);
  await writeFile(operatorMetadata, originalMetadata, { mode: 0o600 });
  await symlink(operatorMetadata, metadataPath);

  await assert.rejects(() => store.read(saved.id), /ELOOP|symlink|symbolic/i);
  assert.equal(await readFile(operatorMetadata, "utf8"), originalMetadata);
  assert.deepEqual((await readdir(directory)).sort(), ["operator-metadata.json"]);
}));

test("cleanup keeps fresh valid attachments and removes expired payloads completely", async () => withTempDir(async directory => {
  const store = createMultiApiAttachmentStore({ directory, maxAgeMs: 60_000 });
  const saved = await store.save({ name: "fresh.png", mime: "image/png", buffer: PNG });
  await writeFile(join(directory, `${saved.id}.png.tmp`), PNG.subarray(0, 4), { mode: 0o600 });
  await writeFile(join(directory, `${saved.id}.json.tmp`), "{}", { mode: 0o600 });

  await store.cleanup();
  assert.deepEqual((await readdir(directory)).sort(), [`${saved.id}.json`, `${saved.id}.png`].sort());
  assert.deepEqual((await store.read(saved.id)).buffer, PNG);

  const metadataPath = join(directory, `${saved.id}.json`);
  const record = JSON.parse(await readFile(metadataPath, "utf8"));
  record.createdAt = Date.now() - 120_000;
  await writeFile(metadataPath, JSON.stringify(record), { mode: 0o600 });

  await store.cleanup();
  assert.deepEqual(await readdir(directory), []);
}));

test("expired attachments are not readable and are removed fail-closed", async () => withTempDir(async directory => {
  const store = createMultiApiAttachmentStore({ directory, maxAgeMs: 60_000 });
  const saved = await store.save({ name: "expired.png", mime: "image/png", buffer: PNG });
  const metadataPath = join(directory, `${saved.id}.json`);
  const record = JSON.parse(await readFile(metadataPath, "utf8"));
  record.createdAt = Date.now() - 120_000;
  await writeFile(metadataPath, JSON.stringify(record), { mode: 0o600 });

  await assert.rejects(() => store.read(saved.id), /expired/i);
  assert.deepEqual(await readdir(directory), []);
}));

test("cleanup removes valid-looking metadata when the committed image is missing or truncated", async () => {
  for (const mode of ["missing", "truncated"]) {
    await withTempDir(async directory => {
      const store = createMultiApiAttachmentStore({ directory });
      const saved = await store.save({ name: "broken.png", mime: "image/png", buffer: PNG });
      const imagePath = join(directory, `${saved.id}.png`);
      if (mode === "missing") await rm(imagePath);
      else await writeFile(imagePath, PNG.subarray(0, 4), { mode: 0o600 });

      await store.cleanup();
      assert.deepEqual(await readdir(directory), [], `${mode} image must not leave retained metadata or partial bytes`);
    });
  }
});

test("cleanup removes corrupted attachments and aged orphan or partial files completely", async () => withTempDir(async directory => {
  const store = createMultiApiAttachmentStore({ directory });
  const corrupted = await store.save({ name: "corrupt.png", mime: "image/png", buffer: PNG });
  await writeFile(join(directory, `${corrupted.id}.json`), "not-json", "utf8");

  const orphanId = randomUUID();
  const orphanImage = join(directory, `${orphanId}.png`);
  const orphanTemp = join(directory, `${orphanId}.png.tmp`);
  await writeFile(orphanImage, PNG, { mode: 0o600 });
  await writeFile(orphanTemp, PNG.subarray(0, 4), { mode: 0o600 });
  const old = new Date(Date.now() - 20 * 60 * 1000);
  await utimes(orphanImage, old, old);
  await utimes(orphanTemp, old, old);

  await store.cleanup();
  assert.deepEqual(await readdir(directory), []);
}));

test("cleanup does not delete a fresh incomplete upload still inside its commit grace period", async () => withTempDir(async directory => {
  const store = createMultiApiAttachmentStore({ directory });
  const orphanId = randomUUID();
  const orphanImage = join(directory, `${orphanId}.png`);
  await writeFile(orphanImage, PNG, { mode: 0o600 });

  await store.cleanup();
  assert.deepEqual(await readdir(directory), [`${orphanId}.png`]);
}));

test("server repeats attachment cleanup without pinning the process open", async () => {
  const source = await readFile(new URL("../server.mjs", import.meta.url), "utf8");
  assert.match(source, /MULTI_API_ATTACHMENT_SWEEP_INTERVAL_MS\s*=\s*15\s*\*\s*60\s*\*\s*1000/);
  assert.match(source, /setInterval\(\(\) => \{\s*void cleanupMultiApiAttachmentsQuietly\(\);\s*\}, MULTI_API_ATTACHMENT_SWEEP_INTERVAL_MS\)/);
  assert.match(source, /multiApiAttachmentSweepTimer\.unref\?\.\(\)/);
  assert.match(source, /clearInterval\(multiApiAttachmentSweepTimer\)/);
});
