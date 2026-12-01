import fs from "node:fs";
import { isLoopbackHostname, type SecretReference } from "../../../../packages/wrapper-contracts/src/index.ts";

export type DefendedOperation = "read" | "mutation" | "tool_execution" | "secret_access" | "network" | "update";

export interface SecurityPing {
  configured: boolean;
  tokenConfigured: boolean;
  available: boolean;
  reason: string;
  version: string | null;
}

export interface DefenseDecision {
  allowed: boolean;
  enforced: boolean;
  reason: string;
  httpStatus?: number;
}

export interface CallerAuth {
  outcome: "authorized" | "forbidden" | "unauthenticated" | "unavailable";
  reason: string;
  httpStatus?: number;
}

export interface SecurityAgentClient {
  readonly url: string;
  readonly tokenConfigured: boolean;
  ping(): Promise<SecurityPing>;
  checkWrapperOperation(operation: DefendedOperation): Promise<DefenseDecision>;
  validateHomeServiceToken(token: string): Promise<CallerAuth>;
  useBrokerSecret(secret: SecretReference): Promise<string>;
}

export class SecurityAgentRefused extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const MAX_BODY = 64 * 1024;
const SAFE_TEXT = /^[\x20-\x7e]{1,160}$/;

function cleanReason(value: unknown, fallback: string): string {
  if (typeof value !== "string" || !SAFE_TEXT.test(value) || /sk-[A-Za-z0-9]|dsasvc_|Bearer\s+/i.test(value)) return fallback;
  return value;
}

async function parseLimitedJson(response: Response): Promise<unknown> {
  const length = Number(response.headers.get("content-length") ?? 0);
  if (length > MAX_BODY) throw new Error("security agent response too large");
  const text = await response.text();
  if (text.length > MAX_BODY) throw new Error("security agent response too large");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error("security agent returned malformed JSON");
  }
}

function loopbackAgentUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" || url.username || url.password || url.search || url.hash) return null;
    if (!isLoopbackHostname(url.hostname)) return null;
    if (url.pathname !== "/" && url.pathname !== "") return null;
    return url.origin;
  } catch {
    return null;
  }
}

export interface SecurityAgentOptions {
  url: string;
  token?: string | null;
  fetchImpl?: typeof fetch;
}

/** Loopback-only Security Agent client. It never caches positive authorization decisions. */
export function createSecurityAgent(options: SecurityAgentOptions): SecurityAgentClient {
  const origin = loopbackAgentUrl(options.url);
  if (!origin) throw new SecurityAgentRefused("invalid-security-agent-url", "Security Agent URL must be a bare http loopback origin");
  const suppliedToken = typeof options.token === "string" && options.token.trim() ? options.token.trim() : null;
  // The owner API token must not be repurposed as a service identity. Wrapper only uses
  // least-privilege service tokens issued for service:wrapper.
  const token = suppliedToken && /^dsasvc_[A-Za-z0-9_-]{16,256}$/.test(suppliedToken) ? suppliedToken : null;
  const fetchImpl = options.fetchImpl ?? fetch;

  const request = async (path: string, init: RequestInit, bearer: string | null): Promise<{ status: number; body: unknown }> => {
    const headers = new Headers(init.headers);
    headers.set("accept", "application/json");
    if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
    if (bearer) headers.set("authorization", `Bearer ${bearer}`);
    const response = await fetchImpl(`${origin}${path}`, { ...init, headers, signal: AbortSignal.timeout(3000) });
    return { status: response.status, body: await parseLimitedJson(response) };
  };

  const unavailable = (reason: string, httpStatus?: number): DefenseDecision => ({ allowed: false, enforced: true, reason, httpStatus });

  return {
    url: origin,
    tokenConfigured: token !== null,

    async ping(): Promise<SecurityPing> {
      try {
        const { status, body } = await request("/v1/health", { method: "GET" }, null);
        const record = body && typeof body === "object" ? body as Record<string, unknown> : {};
        const version = typeof record.version === "string" && /^\d+\.\d+\.\d+$/.test(record.version) ? record.version : null;
        if (status === 200 && record.ok === true) return { configured: true, tokenConfigured: token !== null, available: true, reason: "connected", version };
        return { configured: true, tokenConfigured: token !== null, available: false, reason: `unexpected health response HTTP ${status}`, version };
      } catch {
        return { configured: true, tokenConfigured: token !== null, available: false, reason: "unreachable", version: null };
      }
    },

    async checkWrapperOperation(operation: DefendedOperation): Promise<DefenseDecision> {
      if (!token) return unavailable("wrapper service token not configured");
      try {
        const { status, body } = await request(`/v1/check?principal=${encodeURIComponent("service:wrapper")}&op=${encodeURIComponent(operation)}`, { method: "GET" }, token);
        const record = body && typeof body === "object" ? body as Record<string, unknown> : {};
        if ((status === 200 || status === 403) && typeof record.allowed === "boolean") {
          return { allowed: status === 200 && record.allowed === true, enforced: true, reason: cleanReason(record.error ?? record.reason, status === 200 ? "allowed" : "blocked-by-countermeasure"), httpStatus: status };
        }
        if (status === 401) return unavailable("wrapper service token rejected", status);
        return unavailable(`security agent check failed with HTTP ${status}`, status);
      } catch {
        return unavailable("security agent unreachable or returned invalid data");
      }
    },

    /** Validate HOME's own caller token. The Security Agent constrains service tokens to their own principal. */
    async validateHomeServiceToken(callerToken: string): Promise<CallerAuth> {
      if (!/^dsasvc_[A-Za-z0-9_-]{16,256}$/.test(callerToken)) return { outcome: "unauthenticated", reason: "malformed service token" };
      try {
        const { status, body } = await request(`/v1/check?principal=${encodeURIComponent("service:home")}&op=read`, { method: "GET" }, callerToken);
        const record = body && typeof body === "object" ? body as Record<string, unknown> : {};
        if (status === 200 && record.allowed === true) return { outcome: "authorized", reason: "authorized", httpStatus: status };
        if (status === 403 && (record.allowed === false || record.error === "other-principal")) return { outcome: "forbidden", reason: cleanReason(record.error ?? record.reason, "blocked-by-countermeasure"), httpStatus: status };
        if (status === 401) return { outcome: "unauthenticated", reason: "service token rejected", httpStatus: status };
        return { outcome: "unavailable", reason: `security agent authentication failed with HTTP ${status}`, httpStatus: status };
      } catch {
        return { outcome: "unavailable", reason: "security agent unreachable or returned invalid data" };
      }
    },

    async useBrokerSecret(secret: SecretReference): Promise<string> {
      if (!token) throw new SecurityAgentRefused("service-token-missing", "wrapper service token not configured");
      if (!secret.ref.startsWith("broker:") || !secret.broker) throw new SecurityAgentRefused("invalid-broker-reference", "invalid broker secret reference");
      let response: { status: number; body: unknown };
      try {
        response = await request("/v1/broker/use", {
          method: "POST",
          body: JSON.stringify({
            lease_id: secret.ref.slice("broker:".length),
            secret_id: secret.broker.secretId,
            purpose: secret.purpose,
            destination: secret.broker.destination,
            operation: secret.broker.operation
          })
        }, token);
      } catch {
        throw new SecurityAgentRefused("broker-unavailable", "Security Agent Secret Broker is unavailable");
      }
      const record = response.body && typeof response.body === "object" ? response.body as Record<string, unknown> : {};
      if (response.status === 200 && typeof record.value === "string" && record.value.length > 0 && record.value.length <= 8192) return record.value;
      const code = typeof record.error === "string" && /^[a-z0-9-]{3,60}$/.test(record.error) ? record.error : `http-${response.status}`;
      throw new SecurityAgentRefused(code, `Secret Broker refused ${secret.ref}: ${code}`);
    }
  };
}

export function securityAgentFromEnv(env: NodeJS.ProcessEnv, fetchImpl?: typeof fetch): SecurityAgentClient | null {
  const raw = env.DEVMOTER_SECURITY_AGENT_URL;
  if (!raw) return null;
  let token = env.DEVMOTER_WRAPPER_SECURITY_AGENT_TOKEN || env.DEVMOTER_SECURITY_AGENT_TOKEN || null;
  const file = env.DEVMOTER_WRAPPER_SECURITY_AGENT_TOKEN_FILE || env.DEVMOTER_SECURITY_AGENT_TOKEN_FILE;
  if (!token && file) {
    try {
      token = fs.readFileSync(file, "utf8").trim();
    } catch {
      token = null;
    }
  }
  try {
    return createSecurityAgent({ url: raw, token, fetchImpl });
  } catch {
    return null;
  }
}
