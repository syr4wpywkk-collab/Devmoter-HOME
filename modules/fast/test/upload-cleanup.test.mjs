import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { cleanupExpiredUploads } from "../server/upload-cleanup.mjs";

function uploadName(timestamp, suffix = "evidence.txt") {
  return `${timestamp}-${randomUUID()}-${suffix}`;
}

test("expired upload files are removed while fresh and unknown files stay in place", async () => {
  const directory = await mkdtemp(join(tmpdir(), "devmoter-upload-cleanup-"));
  try {
    const now = 1_800_000_000_000;
    const expired = uploadName(now - 61 * 60 * 1000);
    const fresh = uploadName(now - 30 * 60 * 1000);
    const unknown = "notes.txt";
    await writeFile(join(directory, expired), "expired upload bytes");
    await writeFile(join(directory, fresh), "fresh upload bytes");
    await writeFile(join(directory, unknown), "not an upload artifact");
    await chmod(directory, 0o755);

    const result = await cleanupExpiredUploads(directory, { ttlMs: 60 * 60 * 1000, now });
    assert.deepEqual(result.removed, [expired]);
    assert.deepEqual((await readdir(directory)).sort(), [fresh, unknown].sort());
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("orphaned upload files from prior processes are removed after the same ttl", async () => {
  const directory = await mkdtemp(join(tmpdir(), "devmoter-upload-orphan-"));
  try {
    const now = Date.now();
    const orphaned = uploadName(now - 2 * 60 * 60 * 1000, "orphan.png");
    const partial = `${uploadName(now - 2 * 60 * 60 * 1000, "partial.png")}.${randomUUID()}.tmp`;
    await writeFile(join(directory, orphaned), "orphaned image bytes");
    await writeFile(join(directory, partial), "partial upload bytes");

    const result = await cleanupExpiredUploads(directory, { ttlMs: 60 * 60 * 1000, now });
    assert.deepEqual(result.removed.sort(), [orphaned, partial].sort());
    assert.deepEqual(await readdir(directory), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("cleanup removes only the expired symlink artifact itself and never follows it", async () => {
  const directory = await mkdtemp(join(tmpdir(), "devmoter-upload-symlink-"));
  const outside = await mkdtemp(join(tmpdir(), "devmoter-upload-outside-"));
  try {
    const now = Date.now();
    const target = join(outside, "target.txt");
    const artifact = uploadName(now - 2 * 60 * 60 * 1000, "link.txt");
    await writeFile(target, "must remain");
    await symlink(target, join(directory, artifact));

    await cleanupExpiredUploads(directory, { ttlMs: 60 * 60 * 1000, now });
    assert.deepEqual(await readdir(directory), []);
    assert.deepEqual(await readdir(outside), ["target.txt"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("server atomically commits uploads and repeats expired upload cleanup", async () => {
  const source = await readFile(new URL("../server.mjs", import.meta.url), "utf8");
  const uploadStart = source.indexOf("async function codexUpload");
  assert.notEqual(uploadStart, -1);
  const uploadEnd = source.indexOf("\nasync function", uploadStart + 1);
  const uploadBody = source.slice(uploadStart, uploadEnd === -1 ? undefined : uploadEnd);
  assert.ok(uploadBody.includes("const temporaryPath ="));
  assert.ok(uploadBody.includes("await rename(temporaryPath, path)"));
  assert.match(source, /cleanupExpiredUploads\(UPLOAD_DIR, \{ ttlMs: UPLOAD_TTL_MS \}\)/);
  assert.match(source, /setInterval\(cleanupExpiredUploadFiles, 10 \* 60 \* 1000\)/);
  assert.match(source, /uploadCleanupTimer\.unref\(\)/);
  assert.match(source, /clearInterval\(uploadCleanupTimer\)/);
});
