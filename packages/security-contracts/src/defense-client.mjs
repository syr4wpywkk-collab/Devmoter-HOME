// Client for the Security Agent's `/v1/check` countermeasure gate.
//
// Enforcement is opt-in: with no agent URL configured, products behave as
// they did before. Once configured, an agent that cannot be reached, answers
// unexpectedly or times out denies everything except reads (fail closed).

export const DEFENDED_OPS = Object.freeze(['read', 'mutation', 'tool_execution', 'secret_access', 'network', 'update']);

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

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
  if (base.protocol !== 'http:' || !LOOPBACK.has(base.hostname)) return closed('agent url must be loopback http');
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
