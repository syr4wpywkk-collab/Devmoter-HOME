import assert from 'node:assert/strict';
import { mkdtemp, open, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { DataStoreError, openDataStore, restoreDataBackup, verifyDataBackup, type StoredRecord } from '../../src/data/store.ts';

async function tempdir(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), 'dmb-data-store-'));
}

function record(collection: StoredRecord['collection'], id: string, key: string | null, body: Record<string, unknown>): Omit<StoredRecord, 'revision'> {
  const at = new Date().toISOString();
  return { collection, id, key, createdAt: at, updatedAt: at, body };
}

test('opens a private migrated store and keeps revisions and history', async () => {
  const dir = await tempdir();
  try {
    const file = path.join(dir, 'shared.sqlite');
    const store = await openDataStore(file);
    assert.equal(store.schemaVersion(), 1);
    assert.equal((await stat(file)).mode & 0o777, 0o600);

    const created = await store.createRecord(record('memories', 'm1', null, { content: 'one' }));
    assert.equal(created.revision, 1);
    const updated = await store.updateRecord({ ...created, revision: 2, updatedAt: new Date().toISOString(), body: { content: 'two' } }, 1);
    assert.equal(updated.revision, 2);
    await assert.rejects(store.updateRecord({ ...updated, revision: 3, body: { content: 'three' } }, 1), (error: unknown) => error instanceof DataStoreError && error.code === 'revision_conflict');
    assert.deepEqual(store.history('memories', 'm1').map((entry) => [entry.revision, entry.action]), [[1, 'create'], [2, 'update']]);

    await store.deleteRecord('memories', 'm1', 2);
    assert.equal(store.getRecord('memories', 'm1'), undefined);
    assert.deepEqual(store.history('memories', 'm1').map((entry) => entry.action), ['create', 'update', 'delete']);
    store.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('serializes competing writers across store instances and keeps aliases unique', async () => {
  const dir = await tempdir();
  try {
    const file = path.join(dir, 'shared.sqlite');
    const first = await openDataStore(file);
    const second = await openDataStore(file);
    const make = (id: string) => ({
      record: record('projects', id, id, { key: id, name: id, rootPath: null, metadata: {}, archived: false }),
      aliases: [{ module: 'fast', externalId: 'same-project', projectId: id, createdAt: new Date().toISOString() }],
    });
    const a = make('p1');
    const b = make('p2');
    const results = await Promise.allSettled([first.createProject(a.record, a.aliases), second.createProject(b.record, b.aliases)]);
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
    assert.equal(results.filter((result) => result.status === 'rejected').length, 1);
    const rejected = results.find((result) => result.status === 'rejected');
    assert.equal((rejected as PromiseRejectedResult).reason.code, 'conflict');
    assert.equal(first.aliases().length, 1);
    first.close();
    second.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('allocates session event sequences atomically', async () => {
  const dir = await tempdir();
  try {
    const store = await openDataStore(path.join(dir, 'shared.sqlite'));
    await store.createRecord(record('sessions', 's1', null, { module: 'fast', status: 'active' }));
    const input = (type: string) => ({ id: type, type, actor: null, at: new Date().toISOString(), payload: {} });
    const [left, right] = await Promise.all([store.appendEvents('s1', [input('a'), input('b')]), store.appendEvents('s1', [input('c'), input('d')])]);
    assert.deepEqual([...left, ...right].map((event) => event.seq).sort(), [1, 2, 3, 4]);
    assert.equal(store.sessionEvents('s1', 0, 10).latestSeq, 4);
    assert.deepEqual(store.sessionEvents('s1', 2, 10).events.map((event) => event.seq), [3, 4]);
    await assert.rejects(store.appendEvents('missing', [input('x')]), /session does not exist/);
    store.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('backup verification catches tampering and restore returns the verified state', async () => {
  const dir = await tempdir();
  try {
    const file = path.join(dir, 'shared.sqlite');
    const backups = path.join(dir, 'backups');
    const store = await openDataStore(file);
    await store.createRecord(record('settings', 'set1', 'user:owner/theme', { scope: 'user:owner', key: 'theme', value: 'dark' }));
    const backup = await store.createBackup(backups);
    assert.equal((await stat(path.join(backup.path, 'manifest.json'))).mode & 0o777, 0o600);
    assert.equal((await verifyDataBackup(backup.path)).ok, true);

    await store.deleteRecord('settings', 'set1', 1);
    assert.equal(store.findRecord('settings', 'user:owner/theme'), undefined);
    await restoreDataBackup(store, backup.path);
    assert.equal(store.findRecord('settings', 'user:owner/theme')?.id, 'set1');

    const bytes = await open(path.join(backup.path, 'data.sqlite'), 'r+');
    await bytes.write(Buffer.from([0xff]), 0, 1, 200);
    await bytes.close();
    await assert.rejects(verifyDataBackup(backup.path), /hash does not match/);

    const missing = path.join(dir, 'not-a-backup');
    await writeFile(path.join(dir, 'unrelated'), 'x');
    await assert.rejects(verifyDataBackup(missing), /backup manifest/);
    store.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('refuses symlinked store and backup directories', async () => {
  const dir = await tempdir();
  try {
    const real = path.join(dir, 'real');
    const link = path.join(dir, 'link');
    await import('node:fs/promises').then(async ({ mkdir, symlink }) => {
      await mkdir(real);
      await symlink(real, link, 'dir');
    });
    await assert.rejects(openDataStore(path.join(link, 'shared.sqlite')), /symlink/);
    const store = await openDataStore(path.join(real, 'shared.sqlite'));
    await assert.rejects(store.createBackup(link), /symlink/);
    store.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a store whose file was replaced fails closed instead of writing the old inode', async () => {
  const dir = await tempdir();
  try {
    const file = path.join(dir, 'shared.sqlite');
    const backups = path.join(dir, 'backups');
    const current = await openDataStore(file);
    const stale = await openDataStore(file);
    await current.createRecord(record('settings', 'set1', 'user:owner/theme', { scope: 'user:owner', key: 'theme', value: 'dark' }));
    const backup = await current.createBackup(backups);
    await restoreDataBackup(current, backup.path);
    assert.equal(current.findRecord('settings', 'user:owner/theme')?.id, 'set1');
    assert.throws(() => stale.getRecord('settings', 'set1'), (error: unknown) => error instanceof DataStoreError && error.code === 'store_replaced');
    await assert.rejects(stale.createRecord(record('settings', 'set2', 'user:owner/editor', { scope: 'user:owner', key: 'editor', value: 'vi' })), (error: unknown) => error instanceof DataStoreError && error.code === 'store_replaced');
    current.close();
    stale.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a newer schema version is refused rather than silently downgraded', async () => {
  const dir = await tempdir();
  try {
    const file = path.join(dir, 'shared.sqlite');
    const store = await openDataStore(file);
    store.close();
    const db = new DatabaseSync(file);
    db.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)').run(999, new Date().toISOString());
    db.close();
    await assert.rejects(openDataStore(file), (error: unknown) => error instanceof DataStoreError && error.code === 'schema_too_new');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
