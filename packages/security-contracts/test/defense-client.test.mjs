import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { brokerForwardBase, checkOperation, defenseConfigFromEnv, redactForAi, useLeasedSecret, validateServiceToken } from '../src/defense-client.mjs';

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

test('secret broker client posts leases with the token and fails closed', async () => {
  const seen = [];
  const server = await agent((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw);
      seen.push({ url: req.url, auth: req.headers.authorization, body });
      res.writeHead(body.lease_id === 'lease-bad' ? 403 : 200, { 'content-type': 'application/json' });
      if (req.url === '/v1/broker/redact') return res.end(JSON.stringify({ text: '[REDACTED]', redacted: true }));
      res.end(JSON.stringify(body.lease_id === 'lease-bad' ? { error: 'lease-denied' } : { value: 'v4lue' }));
    });
  });
  const config = { url: `http://127.0.0.1:${server.address().port}`, token: TOKEN };
  const lease = { leaseId: 'lease-1', secretId: 'sec-1', purpose: 'codex run', destination: 'https://api.openai.com', operation: 'chat' };
  assert.deepEqual(await useLeasedSecret(config, lease), { ok: true, value: 'v4lue' });
  assert.deepEqual(seen[0], { url: '/v1/broker/use', auth: `Bearer ${TOKEN}`, body: { lease_id: 'lease-1', secret_id: 'sec-1', purpose: 'codex run', destination: 'https://api.openai.com', operation: 'chat' } });
  assert.deepEqual(await useLeasedSecret(config, { ...lease, leaseId: 'lease-bad' }), { ok: false, error: 'lease-denied' });
  assert.deepEqual(await redactForAi(config, 'sk-secret'), { ok: true, text: '[REDACTED]', redacted: true });
  server.close();
  assert.equal((await redactForAi(config, 'x')).ok, false, 'unreachable agent: do not send');
  assert.equal((await redactForAi(null, 'x')).ok, false);
  assert.equal((await useLeasedSecret({ url: 'http://example.com', token: TOKEN }, lease)).error, 'agent url must be loopback http');
});

test('forward base points an API client at the broker with the service token', () => {
  const config = { url: 'http://127.0.0.1:8795', token: TOKEN };
  assert.deepEqual(brokerForwardBase(config, 'lease_abc1', 'https://api.openai.com/v1/'), {
    ok: true,
    baseUrl: 'http://127.0.0.1:8795/v1/broker/forward/lease_abc1/v1',
    apiKey: TOKEN,
  });
  assert.equal(brokerForwardBase(config, 'lease_a', 'https://api.anthropic.com').baseUrl, 'http://127.0.0.1:8795/v1/broker/forward/lease_a');
  assert.equal(brokerForwardBase(config, '../x', 'https://api.openai.com').ok, false);
  assert.equal(brokerForwardBase({ url: 'http://example.com', token: TOKEN }, 'lease_a', 'https://api.openai.com').error, 'agent url must be loopback http');
  assert.equal(brokerForwardBase(null, 'lease_a', 'https://api.openai.com').ok, false);
});

test('caller-presented service tokens are validated without using a callee token or positive cache', async () => {
  const seen = [];
  let allow = true;
  const server = await agent((req, res) => {
    seen.push({ url: req.url, authorization: req.headers.authorization });
    res.writeHead(allow ? 200 : 403, { 'content-type': 'application/json' });
    res.end(JSON.stringify(allow ? { allowed: true } : { allowed: false, reason: 'revoked' }));
  });
  const config = { url: `http://127.0.0.1:${server.address().port}` };
  const callerToken = `dsasvc_${'a'.repeat(64)}`;
  const first = await validateServiceToken(config, callerToken, { principal: 'service:home', op: 'read' });
  assert.deepEqual([first.ok, first.status, first.principal], [true, 200, 'service:home']);
  assert.equal(seen[0].authorization, `Bearer ${callerToken}`);
  const query = new URL(seen[0].url, 'http://x').searchParams;
  assert.equal(query.get('principal'), 'service:home');
  assert.equal(query.get('op'), 'read');
  allow = false;
  const second = await validateServiceToken(config, callerToken, { principal: 'service:home', op: 'read' });
  assert.equal(second.ok, false, 'no positive cache after revocation or countermeasure change');
  assert.equal(second.status, 403);
  server.close();
});

test('service token validation fails closed for malformed input, remote URLs and agent failure', async () => {
  assert.equal((await validateServiceToken(null, 'dsasvc_x', { principal: 'service:home' })).status, 503);
  assert.equal((await validateServiceToken({ url: 'http://example.com' }, `dsasvc_${'b'.repeat(64)}`, { principal: 'service:home' })).status, 503);
  assert.equal((await validateServiceToken({ url: 'http://127.0.0.1:1' }, 'token', { principal: 'service:home' })).status, 401);
  assert.equal((await validateServiceToken({ url: 'http://127.0.0.1:1' }, 'dsasvc_x', { principal: 'agent:fast' })).status, 400);
  assert.equal((await validateServiceToken({ url: 'http://127.0.0.1:1' }, 'dsasvc_x', { principal: 'service:home', op: 'format_disk' })).status, 400);
  const server = await agent((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{bad json');
  });
  const malformed = await validateServiceToken({ url: `http://127.0.0.1:${server.address().port}` }, `dsasvc_${'c'.repeat(64)}`, { principal: 'service:home' });
  assert.deepEqual([malformed.ok, malformed.status], [false, 503]);
  server.close();
});
