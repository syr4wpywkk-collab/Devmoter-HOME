import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createMultiApiAttachmentStore } from "../server/multi-api-attachments.mjs";
import { writeFileNoFollow } from "../server/safe-file.mjs";
import {
  BACKEND_UPLOAD_TTL_MS,
  parseBackendUploadName,
  sweepBackendUploadDirectory
} from "../server/upload-lifecycle.mjs";

const VALID_ID = "11111111-1111-4111-8111-111111111111";

async function temporaryDirectory(prefix, run) {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("API attachment save failure removes partial image and metadata state", async () => {
  await temporaryDirectory("devmoter-api-attach-fail-", async directory => {
    const store = createMultiApiAttachmentStore({
      directory,
      writeFileImpl: async (path, data, options) => {
        if (path.endsWith(".json.tmp")) throw new Error("injected metadata failure");
        return writeFileNoFollow(path, data, options);
      }
    });

    await assert.rejects(
      store.save({ name: "photo.png", mime: "image/png", buffer: Buffer.from([1, 2, 3]) }),
      /injected metadata failure/
    );
    assert.deepEqual(await readdir(directory), []);
  });
});

test("API attachment expiry is enforced on read and removes both files", async () => {
  await temporaryDirectory("devmoter-api-attach-expiry-", async directory => {
    let clock = 1_000_000;
    const store = createMultiApiAttachmentStore({
      directory,
      maxAgeMs: 1_000,
      now: () => clock
    });
    const saved = await store.save({ name: "photo.png", mime: "image/png", buffer: Buffer.from([1]) });

    clock += 1_001;
    await assert.rejects(store.read(saved.id), /unavailable or expired/i);
    assert.deepEqual(await readdir(directory), []);
  });
});

test("API attachment cleanup removes corrupt records, orphaned images, and preserves unknown operator files", async () => {
  await temporaryDirectory("devmoter-api-attach-orphan-", async directory => {
    const store = createMultiApiAttachmentStore({ directory, orphanGraceMs: 0 });
    const saved = await store.save({ name: "photo.png", mime: "image/png", buffer: Buffer.from([1, 2]) });
    await writeFile(join(directory, `${saved.id}.json`), "{corrupt", { mode: 0o600 });

    await writeFile(join(directory, `${VALID_ID}.png`), Buffer.from([9]), { mode: 0o600 });
    await writeFile(join(directory, "operator-note.txt"), "leave me", { mode: 0o600 });
    await store.cleanup();

    assert.deepEqual(await readdir(directory), ["operator-note.txt"]);
  });
});

test("API attachment store enforces count and aggregate payload limits by evicting oldest", async () => {
  await temporaryDirectory("devmoter-api-attach-caps-", async directory => {
    let clock = 1_000;
    const store = createMultiApiAttachmentStore({
      directory,
      maxBytes: 16,
      maxEntries: 2,
      maxTotalBytes: 20,
      now: () => clock++
    });
    const first = await store.save({ name: "one.png", mime: "image/png", buffer: Buffer.alloc(10, 1) });
    const second = await store.save({ name: "two.png", mime: "image/png", buffer: Buffer.alloc(10, 2) });
    const third = await store.save({ name: "three.png", mime: "image/png", buffer: Buffer.alloc(10, 3) });

    await assert.rejects(store.read(first.id), /ENOENT|unavailable|expired/i);
    assert.equal((await store.read(second.id)).size, 10);
    assert.equal((await store.read(third.id)).size, 10);
    const result = await store.cleanup();
    assert.equal(result.remaining, 2);
    assert.equal(result.bytes, 20);
  });
});

test("API attachment read removes a record whose bytes no longer match metadata", async () => {
  await temporaryDirectory("devmoter-api-attach-tamper-", async directory => {
    const store = createMultiApiAttachmentStore({ directory });
    const saved = await store.save({ name: "photo.png", mime: "image/png", buffer: Buffer.from([1, 2, 3]) });
    await writeFile(join(directory, `${saved.id}.png`), Buffer.from([1, 2, 3, 4]), { mode: 0o600 });

    await assert.rejects(store.read(saved.id), /invalid attachment file/i);
    assert.deepEqual(await readdir(directory), []);
  });
});

test("backend upload sweep removes expired files and leaves unknown files untouched", async () => {
  await temporaryDirectory("devmoter-backend-upload-expiry-", async directory => {
    const now = 1_800_000_000_000;
    const expiredName = `${now - BACKEND_UPLOAD_TTL_MS - 1}-${VALID_ID}-old.txt`;
    const freshName = `${now}-${VALID_ID}-fresh.txt`;
    await writeFile(join(directory, expiredName), "old");
    await writeFile(join(directory, freshName), "fresh");
    await writeFile(join(directory, "operator-file.txt"), "keep");

    const result = await sweepBackendUploadDirectory(directory, { now: () => now });
    assert.equal(result.remaining, 1);
    assert.deepEqual((await readdir(directory)).sort(), [freshName, "operator-file.txt"].sort());
  });
});

test("backend upload sweep enforces entry and byte caps oldest-first", async () => {
  await temporaryDirectory("devmoter-backend-upload-caps-", async directory => {
    const now = 1_800_000_000_000;
    const names = [
      `${now - 300}-${VALID_ID}-one.bin`,
      `${now - 200}-22222222-2222-4222-8222-222222222222-two.bin`,
      `${now - 100}-33333333-3333-4333-8333-333333333333-three.bin`
    ];
    for (const name of names) await writeFile(join(directory, name), Buffer.alloc(10));

    const result = await sweepBackendUploadDirectory(directory, {
      now: () => now,
      maxEntries: 2,
      maxTotalBytes: 20
    });
    assert.equal(result.remaining, 2);
    assert.equal(result.bytes, 20);
    assert.deepEqual((await readdir(directory)).sort(), names.slice(1).sort());
  });
});

test("backend upload filename parser accepts only the server-generated shape", () => {
  const parsed = parseBackendUploadName(`1800000000000-${VALID_ID}-notes.txt`);
  assert.equal(parsed.createdAt, 1_800_000_000_000);
  assert.equal(parsed.safeName, "notes.txt");
  assert.equal(parseBackendUploadName("notes.txt"), null);
  assert.equal(parseBackendUploadName(`1800000000000-not-a-uuid-notes.txt`), null);
  assert.equal(parseBackendUploadName(`1800000000000-${VALID_ID}-not generated.txt`), null);
});
