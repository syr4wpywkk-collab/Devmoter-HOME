import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cleanupTemporaryUploads,
  removeTemporaryUploadFile,
  writeTemporaryUploadFile
} from "../server/upload-temp-files.mjs";

async function withUploadDir(run) {
  const directory = await mkdtemp(join(tmpdir(), "devmoter-upload-temp-"));
  try { await run(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}

function uploadName(name = "1740000000000-123e4567-e89b-42d3-a456-426614174000-image.png") {
  return name;
}

test("temporary agent uploads are written atomically with private permissions", async () => withUploadDir(async directory => {
  const finalPath = join(directory, uploadName());
  await writeTemporaryUploadFile(directory, finalPath, Buffer.from("image-bytes"));
  assert.equal((await readFile(finalPath)).toString(), "image-bytes");
  assert.equal((await stat(finalPath)).mode & 0o777, 0o600);
  assert.deepEqual((await readdir(directory)).filter(name => name.endsWith(".tmp")), []);
}));

test("failed temporary upload writes do not leave partial final files", async () => withUploadDir(async directory => {
  const finalPath = join(directory, uploadName());
  await writeFile(finalPath, "existing");
  await assert.rejects(writeTemporaryUploadFile(directory, finalPath, Buffer.from("replacement")));
  assert.equal((await readFile(finalPath, "utf8")), "existing");
  assert.deepEqual((await readdir(directory)).filter(name => name.endsWith(".tmp")), []);
}));

test("upload deletion is confined to validated files inside the upload directory", async () => withUploadDir(async directory => {
  const finalPath = join(directory, uploadName());
  await writeTemporaryUploadFile(directory, finalPath, Buffer.from("image-bytes"));
  await removeTemporaryUploadFile(directory, finalPath);
  await assert.rejects(stat(finalPath));
  await assert.rejects(removeTemporaryUploadFile(directory, join(directory, "..", "outside.txt")));
  await assert.rejects(removeTemporaryUploadFile(directory, join(directory, "ordinary.txt")));
}));

test("cleanup removes only stale upload files and stale incomplete writes", async () => withUploadDir(async directory => {
  const now = Date.now();
  const old = new Date(now - 2 * 60 * 60 * 1000);
  const freshUpload = join(directory, uploadName("1740000000001-123e4567-e89b-42d3-a456-426614174000-fresh.png"));
  const staleUpload = join(directory, uploadName("1740000000002-123e4567-e89b-42d3-a456-426614174000-stale.png"));
  const staleTemp = join(directory, ".upload-1-123e4567-e89b-42d3-a456-426614174000.tmp");
  const unrelated = join(directory, "ordinary.txt");
  await writeFile(freshUpload, "fresh");
  await writeFile(staleUpload, "stale");
  await writeFile(staleTemp, "partial");
  await writeFile(unrelated, "unrelated");
  await utimes(staleUpload, old, old);
  await utimes(staleTemp, old, old);
  await utimes(unrelated, old, old);

  const result = await cleanupTemporaryUploads(directory, { now });
  assert.equal(result.removed, 2);
  assert.deepEqual(result.errors, []);
  assert.deepEqual((await readdir(directory)).sort(), [
    "1740000000001-123e4567-e89b-42d3-a456-426614174000-fresh.png",
    "ordinary.txt"
  ].sort());
}));
