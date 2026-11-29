/**
 * Security Agent boundary. Privileged actions need an explicit allow from the Security Agent;
 * when it is not configured, unreachable, slow or answers anything else, the answer is deny.
 * The request/response shape is provisional until the Security Agent spec lands.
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

export class HttpSecurityAgent implements SecurityAuthorizer {
  private readonly url: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(url: string, fetchImpl: typeof fetch = fetch, timeoutMs = 3000) {
    this.url = url;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  async status(): Promise<SecurityStatus> {
    try {
      const res = await this.fetchImpl(`${this.url}/health`, { signal: AbortSignal.timeout(this.timeoutMs) });
      return { configured: true, available: res.ok, detail: res.ok ? null : `HTTP ${res.status}` };
    } catch {
      return { configured: true, available: false, detail: 'security_agent_unreachable' };
    }
  }

  async authorize(req: SecurityRequest): Promise<SecurityDecision> {
    try {
      const res = await this.fetchImpl(`${this.url}/v1/authorize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(req),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) return { allow: false, reason: `security_agent_http_${res.status}`, source: 'fail-closed' };
      const body = (await res.json()) as { allow?: unknown; reason?: unknown };
      if (body.allow === true) return { allow: true, reason: String(body.reason ?? 'allowed'), source: 'security-agent' };
      return { allow: false, reason: String(body.reason ?? 'denied'), source: 'security-agent' };
    } catch {
      return { allow: false, reason: 'security_agent_unavailable', source: 'fail-closed' };
    }
  }
}
