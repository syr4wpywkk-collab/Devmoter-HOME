// Asks the DevMoter Security Agent (`devmoter-security serve`) whether an
// operation is blocked by an active countermeasure.
//
// Opt-in: without DEVMOTER_SECURITY_AGENT_URL, Base behaves as before. Once
// configured, an agent that cannot be reached or answers unexpectedly denies
// everything except reads (fail closed).

import { readFile } from 'node:fs/promises';

export type DefendedOp = 'read' | 'mutation';

export interface DefenseDecision {
  allowed: boolean;
  reason: string;
}

export interface DefenseStatus {
  available: boolean;
  detail: string;
}

export interface DefenseGate {
  check(principal: string, op: DefendedOp): Promise<DefenseDecision>;
  /** Authenticated connectivity/permission probe. It never treats an unreachable agent as healthy. */
  ping(): Promise<DefenseStatus>;
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const MAX_RESPONSE_CHARS = 64 * 1024;

export function createDefenseGate(options: { url: string; token: string; timeoutMs?: number; fetchImpl?: typeof fetch; requireAuthenticatedReads?: boolean }): DefenseGate {
  const timeoutMs = options.timeoutMs ?? 1500;
  const fetchImpl = options.fetchImpl ?? fetch;
  return {
    async check(principal, op) {
      const closed = (why: string): DefenseDecision => ({ allowed: op === 'read' && options.requireAuthenticatedReads !== true, reason: `the security agent is unavailable (${why})` });
      let url: URL;
      try {
        url = new URL('/v1/check', options.url);
      } catch {
        return closed('invalid url');
      }
      if (url.protocol !== 'http:' || !LOOPBACK.has(url.hostname)) return closed('the agent url must be loopback http');
      if (options.token === '') return closed('no token');
      url.searchParams.set('principal', principal);
      url.searchParams.set('op', op);
      try {
        const response = await fetchImpl(url, {
          headers: { authorization: `Bearer ${options.token}` },
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (response.status !== 200 && response.status !== 403) return closed(`HTTP ${response.status}`);
        const text = await response.text();
        if (text.length > MAX_RESPONSE_CHARS) return closed('oversized response');
        const body: unknown = JSON.parse(text);
        const allowed = (body as { allowed?: unknown } | null)?.allowed;
        if (typeof allowed !== 'boolean' || allowed !== (response.status === 200)) return closed('malformed decision');
        const reason = (body as { reason?: unknown }).reason;
        return { allowed, reason: typeof reason === 'string' ? reason : '' };
      } catch (error) {
        return closed(error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'unreachable');
      }
    },
    async ping() {
      const unavailable = (detail: string): DefenseStatus => ({ available: false, detail });
      let url: URL;
      try {
        url = new URL('/v1/check', options.url);
      } catch {
        return unavailable('invalid security agent url');
      }
      if (url.protocol !== 'http:' || !LOOPBACK.has(url.hostname)) return unavailable('the security agent url is not loopback http');
      if (options.token === '') return unavailable('the service token is missing or unreadable');
      url.searchParams.set('principal', 'service:base');
      url.searchParams.set('op', 'read');
      try {
        const response = await fetchImpl(url, {
          headers: { authorization: `Bearer ${options.token}` },
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (response.status === 401) return unavailable('the security agent rejected the service token');
        if (response.status !== 200 && response.status !== 403) return unavailable(`the security agent answered HTTP ${response.status}`);
        const text = await response.text();
        if (text.length > MAX_RESPONSE_CHARS) return unavailable('the security agent response is oversized');
        const body: unknown = JSON.parse(text);
        const allowed = (body as { allowed?: unknown } | null)?.allowed;
        if (typeof allowed !== 'boolean' || allowed !== (response.status === 200)) return unavailable('the security agent response is malformed');
        return { available: true, detail: response.status === 200 ? 'authenticated service token accepted' : 'authenticated; a countermeasure currently denies reads' };
      } catch (error) {
        return unavailable(error instanceof Error && error.name === 'TimeoutError' ? 'the security agent timed out' : 'the security agent is unreachable');
      }
    },
  };
}

/** Reads DEVMOTER_SECURITY_AGENT_URL and DEVMOTER_SECURITY_AGENT_TOKEN(_FILE); undefined when the URL is unset. */
export async function defenseGateFromEnv(env: NodeJS.ProcessEnv): Promise<DefenseGate | undefined> {
  const url = env.DEVMOTER_SECURITY_AGENT_URL?.trim();
  const strict = env.DEVMOTER_BASE_REQUIRE_SECURITY_READS === '1';
  if (!url && !strict) return undefined;
  let token = env.DEVMOTER_SECURITY_AGENT_TOKEN?.trim() ?? '';
  if (token === '' && env.DEVMOTER_SECURITY_AGENT_TOKEN_FILE) {
    token = (await readFile(env.DEVMOTER_SECURITY_AGENT_TOKEN_FILE, 'utf8').catch(() => '')).trim();
  }
  return createDefenseGate({ url: url ?? "", token, requireAuthenticatedReads: strict });
}
