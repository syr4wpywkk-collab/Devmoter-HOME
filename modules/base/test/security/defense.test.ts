import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { createDefenseGate, defenseGateFromEnv } from '../../src/security/defense.ts';

const TOKEN = 'k'.repeat(32);

async function agent(handler: http.RequestListener): Promise<{ url: string; server: http.Server }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

test('no agent configured leaves Base unchanged', async () => {
  assert.equal(await defenseGateFromEnv({}), undefined);
});

test('relays the agent decision and sends the token', async () => {
  let seen: http.IncomingMessage | undefined;
  const { url, server } = await agent((request, response) => {
    seen = request;
    const op = new URL(request.url ?? '/', 'http://x').searchParams.get('op');
    response.writeHead(op === 'mutation' ? 403 : 200);
    response.end(JSON.stringify({ allowed: op !== 'mutation', reason: op === 'mutation' ? 'deny_operation is active' : 'ok' }));
  });
  try {
    const gate = createDefenseGate({ url, token: TOKEN });
    assert.deepEqual(await gate.check('service:base', 'mutation'), { allowed: false, reason: 'deny_operation is active' });
    assert.equal(seen?.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(new URL(seen?.url ?? '/', 'http://x').searchParams.get('principal'), 'service:base');
    assert.equal((await gate.check('service:base', 'read')).allowed, true);
  } finally {
    server.close();
  }
});

test('an unusable agent denies mutations but not reads', async () => {
  const { url, server } = await agent((_request, response) => {
    response.writeHead(200);
    response.end(JSON.stringify({ allowed: false }));
  });
  const hang = await agent(() => {});
  try {
    for (const gate of [
      createDefenseGate({ url, token: TOKEN }),
      createDefenseGate({ url: 'http://127.0.0.1:1', token: TOKEN }),
      createDefenseGate({ url, token: '' }),
      createDefenseGate({ url: 'http://example.com', token: TOKEN }),
      createDefenseGate({ url: 'not a url', token: TOKEN }),
      createDefenseGate({ url: hang.url, token: TOKEN, timeoutMs: 100 }),
    ]) {
      assert.equal((await gate.check('service:base', 'mutation')).allowed, false);
      assert.equal((await gate.check('service:base', 'read')).allowed, true);
    }
  } finally {
    server.close();
    hang.server.closeAllConnections();
    hang.server.close();
  }
});

test('ping verifies connectivity and service-token authorization without treating a deny answer as agent failure', async () => {
  let status = 200;
  let auth: string | undefined;
  const { url, server } = await agent((request, response) => {
    auth = request.headers.authorization;
    response.writeHead(status);
    response.end(JSON.stringify({ allowed: status === 200, reason: status === 200 ? 'ok' : 'denied' }));
  });
  try {
    const gate = createDefenseGate({ url, token: TOKEN });
    assert.deepEqual(await gate.ping(), { available: true, detail: 'authenticated service token accepted' });
    assert.equal(auth, `Bearer ${TOKEN}`);
    status = 403;
    assert.deepEqual(await gate.ping(), { available: true, detail: 'authenticated; a countermeasure currently denies reads' });
    status = 401;
    assert.equal((await gate.ping()).available, false);
  } finally {
    server.close();
  }
});

test('ping reports unreachable and malformed agents as unavailable', async () => {
  const malformed = await agent((_request, response) => {
    response.writeHead(200);
    response.end('not json');
  });
  try {
    assert.equal((await createDefenseGate({ url: 'http://127.0.0.1:1', token: TOKEN }).ping()).available, false);
    assert.equal((await createDefenseGate({ url: malformed.url, token: TOKEN }).ping()).available, false);
    assert.equal((await createDefenseGate({ url: malformed.url, token: '' }).ping()).detail, 'the service token is missing or unreadable');
    assert.equal((await createDefenseGate({ url: 'http://example.com', token: TOKEN }).ping()).available, false);
  } finally {
    malformed.server.close();
  }
});

test('the token can come from a file', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dmb-defense-'));
  let auth: string | undefined;
  const { url, server } = await agent((request, response) => {
    auth = request.headers.authorization;
    response.writeHead(200);
    response.end(JSON.stringify({ allowed: true }));
  });
  try {
    await writeFile(path.join(dir, 'api-token'), `${TOKEN}\n`);
    const gate = await defenseGateFromEnv({ DEVMOTER_SECURITY_AGENT_URL: url, DEVMOTER_SECURITY_AGENT_TOKEN_FILE: path.join(dir, 'api-token') });
    assert.equal((await gate?.check('service:base', 'mutation'))?.allowed, true);
    assert.equal(auth, `Bearer ${TOKEN}`);
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});


test('strict shared security mode denies reads and writes without an authenticated decision', async () => {
  const gate = await defenseGateFromEnv({ DEVMOTER_BASE_REQUIRE_SECURITY_READS: '1' });
  assert.equal((await gate?.check('service:base', 'read'))?.allowed, false);
  assert.equal((await gate?.check('service:base', 'mutation'))?.allowed, false);
  const strict = createDefenseGate({ url: 'http://127.0.0.1:1', token: TOKEN, requireAuthenticatedReads: true });
  assert.equal((await strict.check('service:base', 'read')).allowed, false);
});
