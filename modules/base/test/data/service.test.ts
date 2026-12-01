import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { DataService } from '../../src/data/service.ts';
import { DataStoreError, openDataStore } from '../../src/data/store.ts';

async function fixture(): Promise<{ dir: string; service: DataService; close: () => void }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dmb-data-service-'));
  const store = await openDataStore(path.join(dir, 'shared.sqlite'));
  return { dir, service: new DataService(store, () => new Date('2026-11-30T12:00:00.000Z')), close: () => store.close() };
}

const code = (error: unknown): string => error instanceof DataStoreError ? error.code : String(error);

test('validated project, session, memory, knowledge, artifact and settings operations round-trip', async () => {
  const { dir, service, close } = await fixture();
  try {
    const project = await service.create('projects', { key: 'main', name: 'Main', aliases: [{ module: 'fast', externalId: 'fast-main' }] });
    assert.equal(project.key, 'main');
    assert.equal(project.revision, 1);
    assert.deepEqual(project.aliases, [{ module: 'fast', externalId: 'fast-main' }]);
    assert.equal((await service.resolveProject('fast', 'fast-main')).id, project.id);

    const session = await service.create('sessions', { module: 'fast', projectId: 'main', title: 'Implement integration' });
    assert.equal(session.projectId, project.id);
    const appended = await service.appendEvents(String(session.id), { events: [{ type: 'message', actor: 'agent', payload: { text: 'hello' } }] });
    assert.equal((appended.events as unknown[]).length, 1);
    assert.equal(service.events(String(session.id), new URLSearchParams('after=0')).latestSeq, 1);

    const memory = await service.create('memories', { agent: 'devagent', kind: 'fact', content: 'uses loopback', projectId: project.id, sessionId: session.id, tags: ['integration'] });
    assert.equal(memory.projectId, project.id);
    assert.equal(memory.sessionId, session.id);
    const knowledge = await service.create('knowledge', { projectId: project.id, title: 'Boundary', content: 'loopback only' });
    assert.equal(knowledge.projectId, project.id);
    const artifact = await service.create('artifacts', { module: 'fast', kind: 'patch', name: 'diff.patch', projectId: project.id, digest: `sha256:${'0'.repeat(64)}`, sizeBytes: 12 });
    assert.equal(artifact.projectId, project.id);

    const setting = await service.putSetting('user:owner', 'theme', { value: 'dark' });
    assert.equal(setting.revision, 1);
    assert.equal(service.getSetting('user:owner', 'theme').value, 'dark');
    const updated = await service.putSetting('user:owner', 'theme', { value: 'light', expectedRevision: 1 });
    assert.equal(updated.revision, 2);
    await assert.rejects(service.putSetting('user:owner', 'theme', { value: 'blue', expectedRevision: 1 }), /revision_conflict|changed by another writer/);

    assert.equal((await service.list('memories', new URLSearchParams(`projectId=${project.id}`))).items.length, 1);
    assert.equal(service.history('projects', String(project.id)).items.length, 1);
  } finally {
    close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('optimistic concurrency is enforced for project updates too', async () => {
  const { dir, service, close } = await fixture();
  try {
    const project = await service.create('projects', { key: 'main', name: 'Main' });
    const first = await service.update('projects', String(project.id), { name: 'One', expectedRevision: 1 });
    assert.equal(first.revision, 2);
    await assert.rejects(
      service.update('projects', String(project.id), { name: 'Two', expectedRevision: 1 }),
      (error: unknown) => code(error) === 'revision_conflict',
    );
    assert.equal((await service.get('projects', String(project.id))).name, 'One');
  } finally {
    close();
    await rm(dir, { recursive: true, force: true });
  }
});

test(' malformed references, secret-looking fields, scalar size limits and closed sessions are rejected', async () => {
  const { dir, service, close } = await fixture();
  try {
    await assert.rejects(service.create('memories', { agent: 'a', kind: 'fact', content: 'x', projectId: 'missing' }), (error: unknown) => code(error) === 'reference_not_found');
    await assert.rejects(service.create('projects', { key: 'main', name: 'Main', metadata: { apiToken: 'secret' } }), (error: unknown) => code(error) === 'secret_field');
    await assert.rejects(service.putSetting('user:owner', 'large', { value: 'x'.repeat(70 * 1024) }), (error: unknown) => code(error) === 'too_large');
    await assert.rejects(service.create('projects', { key: 'main', name: 'Main', unexpected: true }), (error: unknown) => code(error) === 'unexpected_field');

    const session = await service.create('sessions', { module: 'fast', title: 'run' });
    await service.update('sessions', String(session.id), { status: 'completed', expectedRevision: 1 });
    await assert.rejects(service.appendEvents(String(session.id), { events: [{ type: 'message' }] }), (error: unknown) => code(error) === 'session_closed');
  } finally {
    close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('settings pagination and scope filtering are applied before the row limit', async () => {
  const { dir, service, close } = await fixture();
  try {
    for (let i = 0; i < 501; i++) await service.putSetting('user:owner', 'key' + i, { value: i });
    assert.equal(service.listSettings(new URLSearchParams('limit=1&offset=500')).items.length, 1);
    assert.equal(service.listSettings(new URLSearchParams('scope=user:owner&limit=1&offset=500')).items.length, 1);
  } finally { close(); await rm(dir, { recursive: true, force: true }); }
});
