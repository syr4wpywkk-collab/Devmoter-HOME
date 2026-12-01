import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test } from 'node:test';
import { readFile } from 'node:fs/promises';

import { createApiServer, type Database } from '../../src/api/server.ts';
import type { SqlAdapter } from '../../src/engines/types.ts';
import { createLogger } from '../../src/logging/logger.ts';

// Load the shared reference validators at runtime without making BASE's own
// toolchain type-check the HOME workspace packages.
const {
  validateModuleHealthReport,
  validateModuleReadinessReport,
  validateCapabilityDiscoveryReport,
  validateModuleIntegrationManifest,
} = await import(new URL('../../../../packages/contracts/src/integration/index.ts', import.meta.url).href) as any;

interface Reply { status: number; body: any }
function call(port: number, path: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, method: 'GET', path }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    request.on('error', reject);
    request.end();
  });
}

let healthy = true;
const adapter: SqlAdapter = {
  engine: 'sqlite',
  kind: 'sql',
  async query() { return { results: [], durationMs: 1 }; },
  async health() { return healthy ? { status: 'ok', version: '3', latencyMs: 1 } : { status: 'unavailable', latencyMs: 1, message: 'private path or engine detail' }; },
  async close() {},
};

describe('canonical integration API', () => {
  let server: http.Server;
  let port: number;
  before(async () => {
    const databases: Database[] = [{ name: 'private-name', engine: 'sqlite', readOnly: false, adapter }];
    server = createApiServer({ databases, logger: createLogger({ sink: () => {} }) });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });
  after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  test('health is canonical process liveness and validates against the shared contract', async () => {
    const reply = await call(port, '/v1/integration/health');
    assert.equal(reply.status, 200);
    assert.deepEqual(validateModuleHealthReport(reply.body), []);
    assert.equal(reply.body.module.id, 'base');
    assert.equal(reply.body.status, 'pass');
  });

  test('readiness is canonical, hides names and engine details, and fails closed when engines fail', async () => {
    const ready = await call(port, '/v1/integration/readiness');
    assert.equal(ready.status, 200);
    assert.deepEqual(validateModuleReadinessReport(ready.body), []);
    assert.equal(ready.body.status, 'ready');
    assert.equal(ready.body.checks.find((check: any) => check.id === 'security-agent')?.status, 'skipped');
    assert.ok(!JSON.stringify(ready.body).includes('private-name'));

    healthy = false;
    try {
      const notReady = await call(port, '/v1/integration/readiness');
      assert.equal(notReady.status, 503);
      assert.deepEqual(validateModuleReadinessReport(notReady.body), []);
      assert.equal(notReady.body.status, 'not-ready');
      assert.ok(!JSON.stringify(notReady.body).includes('private path'));
    } finally {
      healthy = true;
    }
  });

  test('readiness reports configured Security Agent connectivity honestly as pass or fail', async () => {
    let available = true;
    const defense = {
      async check() { return { allowed: true, reason: 'ok' }; },
      async ping() { return available ? { available: true, detail: 'authenticated service token accepted' } : { available: false, detail: 'the security agent is unreachable' }; },
    };
    const gated = createApiServer({
      databases: [{ name: 'private-name', engine: 'sqlite', readOnly: false, adapter }],
      logger: createLogger({ sink: () => {} }),
      defense,
    });
    await new Promise<void>((resolve) => gated.listen(0, '127.0.0.1', resolve));
    const gatedPort = (gated.address() as AddressInfo).port;
    try {
      const passing = await call(gatedPort, '/v1/integration/readiness');
      const check = passing.body.checks.find((item: any) => item.id === 'security-agent');
      assert.equal(check?.status, 'pass');
      assert.equal(check?.dependency, 'security-agent');
      assert.equal(passing.status, 200, 'the optional dependency does not make BASE not-ready');

      available = false;
      const failing = await call(gatedPort, '/v1/integration/readiness');
      const failedCheck = failing.body.checks.find((item: any) => item.id === 'security-agent');
      assert.equal(failedCheck?.status, 'fail');
      assert.equal(failedCheck?.detail, 'the security agent is unreachable');
      assert.equal(failing.status, 200, 'optional dependency failure remains visible without falsely claiming total unreadiness');
    } finally {
      await new Promise<void>((resolve) => gated.close(() => resolve()));
    }
  });

  test('capability discovery is canonical and never advertises deferred data contracts as callable', async () => {
    const reply = await call(port, '/v1/integration/capabilities');
    assert.equal(reply.status, 200);
    assert.deepEqual(validateCapabilityDiscoveryReport(reply.body), []);
    const capabilities = new Map<string, any>(reply.body.capabilities.map((capability: any) => [capability.id, capability]));
    assert.equal(capabilities.get('rest-api')?.status, 'available');
    for (const id of ['shared-data-store', 'project-references', 'ai-session-history', 'agent-memory', 'user-settings', 'knowledge-base', 'artifact-metadata']) {
      assert.equal(capabilities.get(id)?.status, 'not-integrated', id);
      assert.equal(capabilities.get(id)?.endpoints, undefined, id);
    }
    assert.equal(capabilities.get('admin-ui')?.status, 'planned');
  });

  test('the module-owned manifest is valid', async () => {
    const manifest = JSON.parse(await readFile(new URL('../../devmoter.module.json', import.meta.url), 'utf8'));
    assert.deepEqual(validateModuleIntegrationManifest(manifest), []);
  });
});
