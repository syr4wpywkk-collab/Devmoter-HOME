import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { checkOperation, defenseConfigFromEnv } from '../src/defense-client.mjs';

const TOKEN = 'k'.repeat(32);

function agent(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(server));
  });
}

test('unconfigured agent keeps existing behaviour', async () => {
  assert.equal(await defenseConfigFromEnv({}), null);
  const r = await checkOperation(null, 'service:base', 'mutation');
  assert.deepEqual([r.allowed, r.enforced], [true, false]);
});

test('relays allow and deny decisions with the token', async () => {
  let seen;
  const server = await agent((req, res) => {
    seen = req;
    const denied = new URL(req.url, 'http://x').searchParams.get('principal') === 'agent:devv';
    res.writeHead(denied ? 403 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ allowed: !denied, reason: denied ? 'stop_agent active' : 'ok' }));
  });
  const config = { url: `http://127.0.0.1:${server.address().port}`, token: TOKEN };
  assert.equal((await checkOperation(config, 'service:base', 'mutation')).allowed, true);
  assert.equal(seen.headers.authorization, `Bearer ${TOKEN}`);
  const denied = await checkOperation(config, 'agent:devv', 'tool_execution');
  assert.deepEqual([denied.allowed, denied.reason], [false, 'stop_agent active']);
  server.close();
});

test('fails closed except for reads', async () => {
  const server = await agent((_req, res) => {
    res.writeHead(500);
    res.end('boom');
  });
  const port = server.address().port;
  for (const config of [
    { url: `http://127.0.0.1:${port}`, token: TOKEN },
    { url: 'http://127.0.0.1:1', token: TOKEN },
    { url: `http://127.0.0.1:${port}`, token: '' },
    { url: 'http://example.com', token: TOKEN },
    { url: 'not a url', token: TOKEN },
  ]) {
    assert.equal((await checkOperation(config, 'service:base', 'mutation')).allowed, false, config.url);
    assert.equal((await checkOperation(config, 'service:base', 'read')).allowed, true, config.url);
  }
  server.close();
  assert.equal((await checkOperation(null, 'service:base', 'format_disk')).allowed, false);
});

test('a 200 that says denied is not trusted as allowed', async () => {
  const server = await agent((_req, res) => {
    res.writeHead(200);
    res.end(JSON.stringify({ allowed: false }));
  });
  const r = await checkOperation({ url: `http://127.0.0.1:${server.address().port}`, token: TOKEN }, 'service:base', 'mutation');
  assert.equal(r.allowed, false);
  server.close();
});

test('times out into a denial', async () => {
  const server = await agent(() => {});
  const r = await checkOperation({ url: `http://127.0.0.1:${server.address().port}`, token: TOKEN }, 'service:base', 'update', { timeoutMs: 100 });
  assert.match(r.reason, /timeout/);
  assert.equal(r.allowed, false);
  server.closeAllConnections();
  server.close();
});
