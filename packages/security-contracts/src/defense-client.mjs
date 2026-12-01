import { isLoopbackHost, parseServicePrincipal } from './index.mjs';

// Client for the Security Agent's `/v1/check` countermeasure gate.
//
// Enforcement is opt-in: with no agent URL configured, products behave as
// they did before. Once configured, an agent that cannot be reached, answers
// unexpectedly or times out denies everything except reads (fail closed).

export const DEFENDED_OPS = Object.freeze(['read', 'mutation', 'tool_execution', 'secret_access', 'network', 'update']);

/** Reads `DEVMOTER_SECURITY_AGENT_URL` and `DEVMOTER_SECURITY_AGENT_TOKEN(_FILE)`; null when unset. */
export async function defenseConfigFromEnv(env = process.env) {
  const url = env.DEVMOTER_SECURITY_AGENT_URL?.trim();
  if (!url) return null;
  let token = env.DEVMOTER_SECURITY_AGENT_TOKEN?.trim() ?? '';
  if (!token && env.DEVMOTER_SECURITY_AGENT_TOKEN_FILE) {
    const { readFile } = await import('node:fs/promises');
    token = (await readFile(env.DEVMOTER_SECURITY_AGENT_TOKEN_FILE, 'utf8').catch(() => '')).trim();
  }
  return { url, token };
}

/**
 * Asks the agent whether `principal` ("kind:id") may perform `op`.
 * Resolves `{ allowed, reason, enforced }`; never throws.
 */
export async function checkOperation(config, principal, op, { timeoutMs = 1500, fetchImpl = globalThis.fetch } = {}) {
  if (!DEFENDED_OPS.includes(op)) return { allowed: false, reason: `unknown operation ${op}`, enforced: true };
  if (!config) return { allowed: true, reason: 'security agent not configured', enforced: false };
  const closed = (why) => ({ allowed: op === 'read', reason: `security agent unavailable (${why}); failing closed`, enforced: true });
  let base;
  try {
    base = new URL(config.url);
  } catch {
    return closed('invalid url');
  }
  if (base.protocol !== 'http:' || !isLoopbackHost(base.hostname)) return closed('agent url must be loopback http');
  if (!config.token) return closed('no token');
  const url = new URL('/v1/check', base);
  url.searchParams.set('principal', principal);
  url.searchParams.set('op', op);
  try {
    const res = await fetchImpl(url, {
      headers: { authorization: `Bearer ${config.token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status !== 200 && res.status !== 403) return closed(`HTTP ${res.status}`);
    const text = await res.text();
    if (text.length > 64 * 1024) return closed('oversized response');
    const body = JSON.parse(text);
    if (typeof body?.allowed !== 'boolean' || body.allowed !== (res.status === 200)) return closed('malformed decision');
    return { allowed: body.allowed, reason: String(body.reason ?? ''), enforced: true };
  } catch (error) {
    return closed(error?.name === 'TimeoutError' ? 'timeout' : 'unreachable');
  }
}

async function brokerPost(config, path, body, { timeoutMs = 3000, fetchImpl = globalThis.fetch } = {}) {
  if (!config) return { ok: false, error: 'security agent not configured' };
  let base;
  try {
    base = new URL(config.url);
  } catch {
    return { ok: false, error: 'invalid url' };
  }
  if (base.protocol !== 'http:' || !isLoopbackHost(base.hostname)) return { ok: false, error: 'agent url must be loopback http' };
  if (!config.token) return { ok: false, error: 'no token' };
  try {
    const res = await fetchImpl(new URL(path, base), {
      method: 'POST',
      headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    if (text.length > 1024 * 1024) return { ok: false, error: 'oversized response' };
    const json = JSON.parse(text);
    return res.status === 200 ? { ok: true, body: json } : { ok: false, error: String(json?.error ?? `HTTP ${res.status}`) };
  } catch (error) {
    return { ok: false, error: error?.name === 'TimeoutError' ? 'timeout' : 'unreachable' };
  }
}

/**
 * Base URL and API key for an API client whose requests go through the Agent's
 * Secret Broker: the Agent adds the leased value and sends the request to the
 * lease's destination, so this process never holds it. `upstreamBaseUrl`'s path
 * (e.g. `/v1` of `https://api.openai.com/v1`) is kept. Resolves
 * `{ ok, baseUrl?, apiKey?, error? }`; the key is the service token, not the secret.
 */
export function brokerForwardBase(config, leaseId, upstreamBaseUrl) {
  if (!config) return { ok: false, error: 'security agent not configured' };
  let base;
  let upstream;
  try {
    base = new URL(config.url);
    upstream = new URL(upstreamBaseUrl);
  } catch {
    return { ok: false, error: 'invalid url' };
  }
  if (base.protocol !== 'http:' || !isLoopbackHost(base.hostname)) return { ok: false, error: 'agent url must be loopback http' };
  if (!config.token) return { ok: false, error: 'no token' };
  if (typeof leaseId !== 'string' || !/^lease_[A-Za-z0-9]{1,128}$/.test(leaseId)) return { ok: false, error: 'invalid lease id' };
  const prefix = upstream.pathname.replace(/\/+$/, '');
  return { ok: true, baseUrl: `${base.origin}/v1/broker/forward/${leaseId}${prefix}`, apiKey: config.token };
}

/**
 * Asks the Secret Broker for a leased secret to inject into one outgoing
 * request or child process. Never log, persist or pass the value to a model.
 * Resolves `{ ok, value?, error? }`; never throws.
 */
export async function useLeasedSecret(config, { leaseId, secretId, purpose, destination, operation }, options) {
  const r = await brokerPost(config, '/v1/broker/use', { lease_id: leaseId, secret_id: secretId, purpose, destination, operation }, options);
  if (!r.ok) return r;
  return typeof r.body?.value === 'string' ? { ok: true, value: r.body.value } : { ok: false, error: 'malformed response' };
}

/**
 * Scrubs text bound for an AI model (secret-shaped tokens and the values in
 * the unlocked vault). Fails closed: `ok: false` means do not send the text.
 */
export async function redactForAi(config, text, options) {
  const r = await brokerPost(config, '/v1/broker/redact', { text }, options);
  if (!r.ok) return r;
  return typeof r.body?.text === 'string' ? { ok: true, text: r.body.text, redacted: r.body.redacted === true } : { ok: false, error: 'malformed response' };
}

/**
 * Validates a caller-presented service token through the Security Agent.
 * This is the reverse of `checkOperation`: the token being authenticated is
 * sent as the bearer credential, never the callee's own token. There is no
 * positive cache, so revocation and countermeasure changes are immediate.
 *
 * Resolves `{ ok, status, code, principal?, reason? }`; never throws.
 */
export async function validateServiceToken(config, presentedToken, { principal, op = 'read', timeoutMs = 1500, fetchImpl = globalThis.fetch } = {}) {
  const fail = (ok, status, code, reason) => ({ ok, status, code, reason });
  if (!config) return fail(false, 503, 'dependency_unavailable', 'security agent not configured');
  if (!DEFENDED_OPS.includes(op)) return fail(false, 400, 'invalid_request', `unknown operation ${op}`);
  const expected = parseServicePrincipal(principal);
  if (!expected) return fail(false, 400, 'invalid_request', 'expected principal must be service:<module-id>');
  if (typeof presentedToken !== 'string' || !/^dsasvc_[0-9a-f]{64}$/.test(presentedToken)) {
    return fail(false, 401, 'unauthorized', 'missing or malformed service token');
  }
  let base;
  try {
    base = new URL(config.url);
  } catch {
    return fail(false, 503, 'dependency_unavailable', 'invalid security agent url');
  }
  if (base.protocol !== 'http:' || !isLoopbackHost(base.hostname)) {
    return fail(false, 503, 'dependency_unavailable', 'security agent url must be loopback http');
  }
  const url = new URL('/v1/check', base);
  url.searchParams.set('principal', principal);
  url.searchParams.set('op', op);
  try {
    const res = await fetchImpl(url, {
      headers: { authorization: `Bearer ${presentedToken}` },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    if (text.length > 64 * 1024) return fail(false, 503, 'dependency_unavailable', 'oversized validation response');
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      return fail(false, 503, 'dependency_unavailable', 'malformed validation response');
    }
    if (res.status === 200 && body?.allowed === true) {
      return { ok: true, status: 200, code: 'ok', principal };
    }
    if (res.status === 401 || res.status === 403) {
      return fail(false, res.status, res.status === 401 ? 'unauthorized' : 'forbidden', String(body?.reason ?? body?.error ?? 'service token rejected'));
    }
    return fail(false, 503, 'dependency_unavailable', `security agent validation returned HTTP ${res.status}`);
  } catch (error) {
    return fail(false, 503, 'dependency_unavailable', error?.name === 'TimeoutError' ? 'security agent validation timeout' : 'security agent unreachable');
  }
}
