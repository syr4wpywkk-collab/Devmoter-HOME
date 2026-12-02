import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createKnowledgeStore, MAX_NOTE_BYTES } from "../server/knowledge-store.mjs";

async function fixture(t, options = {}) {
  const base = await mkdtemp(join(tmpdir(), "devmoter-knowledge-"));
  const rootDir = join(base, "knowledge");
  const project = { id: "project-1", path: join(base, "project") };
  await mkdir(project.path);
  const store = createKnowledgeStore({ rootDir, getProjectById: async id => id === project.id ? project : null, ...options });
  t.after(async () => { store.close(); await rm(base, { recursive: true, force: true }); });
  return { base, rootDir, store, project };
}

async function expectOwnerOnlyIndex(rootDir) {
  if (process.platform === "win32") return;
  for (const suffix of ["", "-wal", "-shm"]) {
    const info = await stat(join(rootDir, `index.sqlite${suffix}`));
    assert.equal(info.mode & 0o777, 0o600, `index.sqlite${suffix} must not be world-readable`);
  }
}

test("Knowledge notes keep stable opaque identity, support duplicate Unicode titles and CRUD", async t => {
  const { store, rootDir, project } = await fixture(t);
  const first = await store.create({ title: "数学 ✨", content: "沖縄のノート\n", projectId: project.id });
  const second = await store.create({ title: "数学 ✨", content: "別の内容" });
  assert.match(first.id, /^[0-9a-f-]{36}$/i);
  assert.notEqual(first.id, second.id);
  assert.equal((await store.read(first.id)).content, "沖縄のノート\n");
  const changed = await store.update(first.id, { title: "名前変更", content: "更新済み" });
  assert.equal(changed.id, first.id);
  assert.equal(changed.projectId, project.id);
  assert.match(await readFile(join(rootDir, first.canonicalPath), "utf8"), /devmoter-knowledge/);
  assert.equal((await store.list()).length, 2);
  assert.deepEqual(await store.remove(first.id), { ok: true, id: first.id, semantics: "permanent" });
  await assert.rejects(store.read(first.id), { status: 404 });
});

test("Knowledge validates project identity and note size boundaries", async t => {
  const { store } = await fixture(t);
  const atLimit = await store.create({ title: "境界", content: "x".repeat(MAX_NOTE_BYTES) });
  assert.equal((await store.read(atLimit.id)).content.length, MAX_NOTE_BYTES);
  await assert.rejects(store.create({ title: "too big", content: "x".repeat(MAX_NOTE_BYTES + 1) }), { status: 413 });
  await assert.rejects(store.create({ title: "invalid project", projectId: "../../project" }), { status: 404 });
  await assert.rejects(store.read("../outside"), { status: 400 });
});

test("Knowledge rejects symlink escapes and rebuilds a deleted index from Markdown", async t => {
  const { base, rootDir, store } = await fixture(t);
  const note = await store.create({ title: "Durable", content: "source text" });
  const outside = join(base, "outside.md");
  await writeFile(outside, "secret");
  await rm(join(rootDir, note.canonicalPath));
  await symlink(outside, join(rootDir, note.canonicalPath));
  await assert.rejects(store.read(note.id), { status: 403 });
  await assert.rejects(store.update(note.id, { content: "overwrite attempt" }), { status: 403 });
  assert.equal(await readFile(outside, "utf8"), "secret");
  await rm(join(rootDir, note.canonicalPath));
  await store.close();
  for (const name of ["index.sqlite", "index.sqlite-shm", "index.sqlite-wal"]) await rm(join(rootDir, name), { force: true });
  const rebuilt = createKnowledgeStore({ rootDir });
  t.after(() => rebuilt.close());
  const recovered = await rebuilt.rebuild();
  assert.equal(recovered.notes, 0);
});

test("Knowledge rejects symlinked SQLite sidecars at the storage boundary", async t => {
  const { base, rootDir, store } = await fixture(t);
  await store.create({ title: "Sidecar boundary", content: "canonical" });
  store.close();

  const outside = join(base, "outside-wal");
  await writeFile(outside, "secret", "utf8");
  await rm(join(rootDir, "index.sqlite-wal"), { force: true });
  await symlink(outside, join(rootDir, "index.sqlite-wal"));

  const reopened = createKnowledgeStore({ rootDir });
  t.after(() => reopened.close());
  await assert.rejects(reopened.list(), { status: 403 });
  assert.equal(await readFile(outside, "utf8"), "secret");
});

test("Knowledge persists across restart, deletion removes canonical Markdown, and storage remains private", async t => {
  const { rootDir, store } = await fixture(t);
  const note = await store.create({ title: "Restart durable", content: "private body" });
  const notePath = join(rootDir, note.canonicalPath);

  if (process.platform !== "win32") {
    assert.equal((await stat(rootDir)).mode & 0o777, 0o700);
    assert.equal((await stat(join(rootDir, "notes"))).mode & 0o777, 0o700);
    assert.equal((await stat(notePath)).mode & 0o777, 0o600);
  }
  await expectOwnerOnlyIndex(rootDir);

  store.close();
  const reopened = createKnowledgeStore({ rootDir });
  t.after(() => reopened.close());
  assert.equal((await reopened.read(note.id)).content, "private body");
  await expectOwnerOnlyIndex(rootDir);
  assert.deepEqual(await reopened.remove(note.id), { ok: true, id: note.id, semantics: "permanent" });
  await assert.rejects(stat(notePath), { code: "ENOENT" });
  assert.deepEqual(await reopened.list(), []);

  reopened.close();
  const afterDelete = createKnowledgeStore({ rootDir });
  t.after(() => afterDelete.close());
  assert.equal((await afterDelete.rebuild()).notes, 0);
  await assert.rejects(afterDelete.read(note.id), { status: 404 });
});

test("Knowledge index rebuild recovers valid and malformed metadata without losing Markdown", async t => {
  const { rootDir, store } = await fixture(t);
  const good = await store.create({ title: "再構築", content: "canonical body" });
  const malformedId = "123e4567-e89b-42d3-a456-426614174000";
  await writeFile(join(rootDir, "notes", `${malformedId}.md`), "<!-- devmoter-knowledge {broken -->\n\nrecover this text", "utf8");
  await store.close();
  for (const name of ["index.sqlite", "index.sqlite-shm", "index.sqlite-wal"]) await rm(join(rootDir, name), { force: true });
  const rebuilt = createKnowledgeStore({ rootDir });
  t.after(() => rebuilt.close());
  assert.equal((await rebuilt.rebuild()).notes, 2);
  assert.equal((await rebuilt.read(good.id)).content, "canonical body");
  assert.equal((await rebuilt.read(malformedId)).content, "<!-- devmoter-knowledge {broken -->\n\nrecover this text");
  assert.equal((await readdir(join(rootDir, "notes"))).length, 2);
});

test("Knowledge rebuild replaces a corrupt SQLite index from canonical note files", async t => {
  const { rootDir, store } = await fixture(t);
  const note = await store.create({ title: "Index recovery", content: "still here" });
  await store.close();
  await writeFile(join(rootDir, "index.sqlite"), "not a sqlite database", "utf8");
  const rebuilt = createKnowledgeStore({ rootDir });
  t.after(() => rebuilt.close());
  assert.equal((await rebuilt.rebuild()).notes, 1);
  assert.equal((await rebuilt.read(note.id)).content, "still here");
});

test("Knowledge API requires a trusted device and applies operation deduplication", async () => {
  const { createKnowledgeApi } = await import("../server/knowledge-api.mjs");
  const api = createKnowledgeApi({ store: { create: async () => ({ id: "x" }) }, authenticateDevice: async req => req.device ? { id: "device" } : null, claimOperation: (_req, res) => { res.writeHead(409); res.end(JSON.stringify({ error: "duplicate" })); return false; } });
  const response = () => ({ writeHead(status) { this.status = status; }, end(body) { this.body = JSON.parse(body); } });
  const unauthorized = response();
  await api.handle({ method: "GET", device: false }, unauthorized, new URL("http://localhost/api/knowledge/notes"));
  assert.equal(unauthorized.status, 401);
  const duplicate = response();
  await api.handle({ method: "POST", device: true, headers: {}, async *[Symbol.asyncIterator]() { yield Buffer.from('{"title":"x"}'); } }, duplicate, new URL("http://localhost/api/knowledge/notes"));
  assert.equal(duplicate.status, 409);
});

test("Knowledge list returns the same public fields as read, pinned notes first", async t => {
  const root = await mkdtemp(join(tmpdir(), "devmoter-knowledge-list-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let tick = 0;
  const store = createKnowledgeStore({
    rootDir: root,
    getProjectById: async id => (id === "p1" ? { id: "p1" } : null),
    now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, ++tick)).toISOString()
  });
  t.after(() => store.close());
  const older = await store.create({ title: "older", content: "a", projectId: "p1", pinned: true });
  const newer = await store.create({ title: "newer", content: "b" });
  const listed = await store.list();
  assert.deepEqual(listed.map(note => note.id), [older.id, newer.id], "pinned note leads even when it is older");
  for (const [item, source] of [[listed[0], older], [listed[1], newer]]) {
    const { content, ...expected } = await store.read(source.id);
    assert.deepEqual(item, expected);
  }
  assert.equal(listed[0].projectId, "p1");
  assert.equal(listed[0].pinned, true);
  assert.equal(listed[1].pinned, false);
  assert.equal(listed[1].projectId, null);
});

test("Knowledge stats are read-only and expose aggregate metadata without titles or content", async t => {
  const emptyRoot = join(await mkdtemp(join(tmpdir(), "devmoter-knowledge-stats-empty-")), "knowledge");
  t.after(() => rm(join(emptyRoot, ".."), { recursive: true, force: true }));
  const emptyStore = createKnowledgeStore({ rootDir: emptyRoot });
  assert.deepEqual(await emptyStore.stats(), { available: true, total: 0, pinned: 0, projectIds: [], truncated: false });
  await assert.rejects(readdir(emptyRoot), /ENOENT/, "stats must not initialize storage");

  const { rootDir, store, project } = await fixture(t);
  const note = await store.create({ title: "secret title", content: "secret content", projectId: project.id, pinned: true });
  await store.create({ title: "other title", content: "other content" });
  await store.close();
  for (const name of ["index.sqlite", "index.sqlite-shm", "index.sqlite-wal"]) await rm(join(rootDir, name), { force: true });
  const passive = createKnowledgeStore({ rootDir });
  t.after(() => passive.close());
  const stats = await passive.stats();
  assert.equal(stats.total, 2);
  assert.equal(stats.pinned, 1);
  assert.deepEqual(stats.projectIds, [project.id]);
  assert.equal(JSON.stringify(stats).includes("secret title"), false);
  assert.equal(JSON.stringify(stats).includes("secret content"), false);
  assert.equal(note.id.length, 36);
  await assert.rejects(readFile(join(rootDir, "index.sqlite")), /ENOENT/, "stats must not recreate the SQLite index");
});
