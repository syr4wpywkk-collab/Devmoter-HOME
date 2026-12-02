/**
 * Security Agent boundary. Privileged actions need an explicit allow from the
 * Security Agent's `/v1/check` countermeasure gate; when it is not configured,
 * unreachable, slow or answers anything else, the answer is deny.
 *
 * `/v1/check` is deliberately small: it answers whether active countermeasures
 * allow a principal to perform a defended operation. Fine-grained permission
 * grants are a separate integration contract still pending in packages/contracts.
 */
export interface SecurityRequest {
  action: 'tool.execute' | 'approval.widen' | 'approval.grant';
  tool: string;
  mode: string;
  sessionId: string | null;
  risk: string;
}

export interface SecurityDecision {
  allow: boolean;
  reason: string;
  source: 'security-agent' | 'fail-closed';
}

export interface SecurityStatus {
  configured: boolean;
  available: boolean;
  detail: string | null;
}

export interface SecurityAuthorizer {
  status(): Promise<SecurityStatus>;
  authorize(req: SecurityRequest): Promise<SecurityDecision>;
}

export class UnconfiguredSecurityAgent implements SecurityAuthorizer {
  async status(): Promise<SecurityStatus> {
    return { configured: false, available: false, detail: 'security_agent_not_configured' };
  }
  async authorize(): Promise<SecurityDecision> {
    return { allow: false, reason: 'security_agent_unavailable', source: 'fail-closed' };
  }
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
export const DEVAGENT_SECURITY_PRINCIPAL = 'service:devagent';

export class HttpSecurityAgent implements SecurityAuthorizer {
  private readonly url: string;
  private readonly token: string;
  private readonly principal: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly configError: string | null;

  constructor(url: string, token = '', fetchImpl: typeof fetch = fetch, timeoutMs = 3000, principal = DEVAGENT_SECURITY_PRINCIPAL) {
    this.url = url.replace(/\/+$/, '');
    this.token = token;
    this.principal = principal;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.configError = validateAgentUrl(this.url) ?? (this.token ? null : 'security_agent_token_missing');
  }

  async status(): Promise<SecurityStatus> {
    if (this.configError) return { configured: true, available: false, detail: this.configError };
    const target = new URL('/v1/check', `${this.url}/`);
    target.searchParams.set('principal', this.principal);
    target.searchParams.set('op', 'read');
    try {
      const res = await this.fetchImpl(target, {
        headers: { authorization: `Bearer ${this.token}` },
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (res.status === 401) return { configured: true, available: false, detail: 'security_agent_token_rejected' };
      if (res.status !== 200 && res.status !== 403) return { configured: true, available: false, detail: `HTTP ${res.status}` };
      const body = (await res.json()) as { allowed?: unknown };
      if (typeof body.allowed !== 'boolean' || body.allowed !== (res.status === 200)) {
        return { configured: true, available: false, detail: 'security_agent_malformed_decision' };
      }
      return { configured: true, available: true, detail: null };
    } catch {
      return { configured: true, available: false, detail: 'security_agent_unreachable' };
    }
  }

  async authorize(_req: SecurityRequest): Promise<SecurityDecision> {
    if (this.configError) return { allow: false, reason: this.configError, source: 'fail-closed' };
    const target = new URL('/v1/check', `${this.url}/`);
    target.searchParams.set('principal', this.principal);
    target.searchParams.set('op', 'tool_execution');
    try {
      const res = await this.fetchImpl(target, {
        headers: { authorization: `Bearer ${this.token}` },
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (res.status !== 200 && res.status !== 403) return { allow: false, reason: `security_agent_http_${res.status}`, source: 'fail-closed' };
      const body = (await res.json()) as { allowed?: unknown; reason?: unknown; policy?: unknown };
      if (typeof body.allowed !== 'boolean' || body.allowed !== (res.status === 200)) {
        return { allow: false, reason: 'security_agent_malformed_decision', source: 'fail-closed' };
      }
      return {
        allow: body.allowed,
        reason: String(body.reason ?? body.policy ?? (body.allowed ? 'no_countermeasure' : 'denied')),
        source: 'security-agent',
      };
    } catch {
      return { allow: false, reason: 'security_agent_unavailable', source: 'fail-closed' };
    }
  }
}

function validateAgentUrl(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'security_agent_url_invalid';
  }
  if (url.protocol !== 'http:' || !LOOPBACK.has(url.hostname)) return 'security_agent_url_not_loopback_http';
  return null;
}


/** Dedicated opt-in caller identity. Do not use the callee's own service token
 * to authenticate HOME. The HOME gateway separately authenticates its owner.
 * No positive decision is cached. */
export interface HomeDelegatedIdentity { id: string; user: string; device: string }
export type HomeDelegationAuthorizer = (token: string, op: 'read' | 'mutation', identity: HomeDelegatedIdentity) => Promise<boolean>;

export function createHomeDelegationAuthorizer(url: string, owner: string, fetchImpl: typeof fetch = fetch): HomeDelegationAuthorizer {
  return async (token, op, identity): Promise<boolean> => {
    if (validateAgentUrl(url) || !/^dsasvc_[0-9a-f]{64}$/.test(token) || !identity ||
        !/^[A-Za-z0-9._-]{1,64}$/.test(owner) || identity.user !== owner ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(identity.id) || !/^home-[A-Za-z0-9_-]{16,59}$/.test(identity.device)) return false;
    const target = new URL('/v1/check', url);
    target.searchParams.set('principal', 'service:home-agent-gateway');
    target.searchParams.set('op', op);
    try {
      const res = await fetchImpl(target, {
        headers: { authorization: 'Bearer ' + token, accept: 'application/json' },
        redirect: 'error', signal: AbortSignal.timeout(3000),
      });
      if (res.status !== 200 || !res.body) { await res.body?.cancel(); return false; }
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          size += next.value.byteLength;
          if (size > 4096) return false;
          chunks.push(next.value);
        }
        const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!body || typeof body !== 'object' || (body as { allowed?: unknown }).allowed !== true) return false;
      } finally { await reader.cancel().catch(() => {}); }
      const parent = await fetchImpl(new URL('/v1/auth/workspace-session/check-agent', url), {
        method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify(identity), redirect: 'error', signal: AbortSignal.timeout(3000),
      });
      if (parent.status !== 200 || !parent.body) { await parent.body?.cancel(); return false; }
      const pr = parent.body.getReader(), pc: Uint8Array[] = [];
      let ps = 0;
      try {
        for (;;) {
          const next = await pr.read(); if (next.done) break;
          ps += next.value.byteLength; if (ps > 4096) return false;
          pc.push(next.value);
        }
        const value: unknown = JSON.parse(Buffer.concat(pc).toString('utf8'));
        return !!value && typeof value === 'object' && (value as { active?: unknown }).active === true;
      } finally { await pr.cancel().catch(() => {}); }
    } catch { return false; }
  };
}
