import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { createApiServer } from '../../src/api/server.ts';
import { DataService } from '../../src/data/service.ts';
import { openDataStore, type BaseDataStore } from '../../src/data/store.ts';
import { createLogger } from '../../src/logging/logger.ts';

interface Reply { status: number; body: any }
function call(port: number, method: string, urlPath: string, body?: unknown): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers: body === undefined ? {} : { 'Content-Type': 'application/json' } }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    request.on('error', reject);
    request.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

describe('BASE-local shared data API', () => {
  let dir: string;
  let store: BaseDataStore;
  let server: http.Server;
  let port: number;
  const lines: string[] = [];

  before(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'dmb-data-api-'));
    store = await openDataStore(path.join(dir, 'shared.sqlite'));
    server = createApiServer({ databases: [], data: new DataService(store), logger: createLogger({ sink: (line) => lines.push(line) }), maxDataBodyBytes: 4096 });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });
  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  test('overview, validated writes, reads, revision conflicts and errors use the API shape', async () => {
    const overview = await call(port, 'GET', '/v1/data');
    assert.equal(overview.status, 200);
    assert.equal(overview.body.service, 'devmoter-base-data');
    assert.equal(overview.body.schemaVersion, 1);

    const created = await call(port, 'POST', '/v1/data/projects', { key: 'main', name: 'Main', aliases: [{ module: 'fast', externalId: 'one' }] });
    assert.equal(created.status, 200);
    const id = created.body.id;
    assert.equal(created.body.revision, 1);
    assert.equal((await call(port, 'GET', `/v1/data/projects/resolve/fast/one`)).body.id, id);

    const updated = await call(port, 'PATCH', `/v1/data/projects/${id}`, { name: 'Renamed', expectedRevision: 1 });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.revision, 2);
    const conflict = await call(port, 'PATCH', `/v1/data/projects/${id}`, { name: 'Other', expectedRevision: 1 });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error.code, 'revision_conflict');

    const secret = await call(port, 'POST', '/v1/data/projects', { key: 'other', name: 'Other', metadata: { password: 'hunter2' } });
    assert.equal(secret.status, 400);
    assert.equal(secret.body.error.code, 'secret_field');
    assert.ok(!JSON.stringify(secret.body).includes('hunter2'));
    assert.ok(!lines.join('\n').includes('hunter2'));

    assert.equal((await call(port, 'GET', `/v1/data/projects/${id}/history`)).body.items.length, 2);
    assert.equal((await call(port, 'POST', '/v1/data/settings', { value: 1 })).status, 405);
    assert.equal((await call(port, 'GET', '/v1/data/not-a-collection')).status, 404);
  });

  test('oversized data bodies and wrong methods fail before reaching the store', async () => {
    const large = await call(port, 'POST', '/v1/data/projects', { key: 'large', name: '' });
    assert.equal(large.status, 400, 'field validation happens after a small bounded body is read');
    const tooLarge = await call(port, 'POST', '/v1/data/projects', { key: 'large', name: 'x'.repeat(6000), padding: 'y'.repeat(6000) });
    assert.equal(tooLarge.status, 413);
    assert.equal(tooLarge.body.error.code, 'body_too_large');
    assert.equal((await call(port, 'PUT', '/v1/data/projects')).status, 405);
  });
});

test('the data API reports unavailable rather than exposing SQL or failing open when unconfigured', async () => {
  const server = createApiServer({ databases: [], logger: createLogger({ sink: () => {} }) });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const reply = await call(port, 'GET', '/v1/data/projects');
  assert.equal(reply.status, 503);
  assert.equal(reply.body.error.code, 'data_store_not_configured');
  await new Promise<void>((resolve) => server.close(() => resolve()));
});
