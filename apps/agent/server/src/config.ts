import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface AgentConfig {
  host: string;
  port: number;
  dataDir: string;
  /** Token the browser presents to this control plane (never the Hermes key). */
  accessToken: string;
  /** Dedicated loopback token the Hermes pre-execution policy bridge presents. */
  toolAuthorizationToken: string;
  homeSso: boolean;
  homeSsoOwner: string;
  engine: 'hermes' | 'mock';
  hermesUrl: string;
  /** Hermes API_SERVER_KEY. Server-side only; never sent to the browser. */
  hermesKey: string;
  securityAgentUrl: string | null;
  /** Service token for the Security Agent. Server-side only; never sent to the browser. */
  securityAgentToken: string;
  staticDir: string | null;
  /** HOME dashboard URL for the back link; only ever a loopback/http(s) URL. */
  homeUrl: string;
  /** Hosts allowed in the Host header (DNS-rebinding guard). */
  allowedHosts: string[];
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AgentConfig {
  const host = env.DEVMOTER_AGENT_HOST ?? '127.0.0.1';
  if (!LOOPBACK.has(host) && env.DEVMOTER_AGENT_ALLOW_NON_LOOPBACK !== '1') {
    throw new Error(
      `Refusing to bind ${host}: DevMoter Agent is local-only by default. ` +
        'Put it behind HOME or set DEVMOTER_AGENT_ALLOW_NON_LOOPBACK=1 deliberately.',
    );
  }
  const homeSso = env.DEVMOTER_AGENT_HOME_SSO === '1';
  const homeSsoOwner = env.DEVMOTER_SECURITY_AGENT_SIGN_IN_USER?.trim() ?? '';
  if (homeSso && (!LOOPBACK.has(host) || !env.DEVMOTER_SECURITY_AGENT_URL || !/^[A-Za-z0-9._-]{1,64}$/.test(homeSsoOwner))) {
    throw new Error('HOME delegation requires a loopback Agent and Security Agent');
  }
  const port = Number(env.DEVMOTER_AGENT_PORT ?? 8650);
  const dataDir = env.DEVMOTER_AGENT_DATA_DIR ?? join(homedir(), '.devmoter', 'agent');
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const engine = env.DEVMOTER_AGENT_ENGINE === 'mock' ? 'mock' : 'hermes';
  const extraHosts = (env.DEVMOTER_AGENT_ALLOWED_HOSTS ?? '').split(',').map((h) => h.trim()).filter(Boolean);
  return {
    host,
    port,
    dataDir,
    accessToken: env.DEVMOTER_AGENT_TOKEN ?? loadOrCreateToken(dataDir),
    toolAuthorizationToken: env.DEVMOTER_AGENT_TOOL_AUTH_TOKEN ?? loadOrCreateToken(dataDir, 'tool-authorization-token'),
    homeSso,
    homeSsoOwner,
    engine,
    hermesUrl: (env.HERMES_API_URL ?? 'http://127.0.0.1:8642').replace(/\/+$/, ''),
    hermesKey: env.HERMES_API_KEY ?? env.API_SERVER_KEY ?? '',
    securityAgentUrl: env.DEVMOTER_SECURITY_AGENT_URL ? env.DEVMOTER_SECURITY_AGENT_URL.replace(/\/+$/, '') : null,
    securityAgentToken: loadSecurityToken(env),
    staticDir: env.DEVMOTER_AGENT_STATIC_DIR ?? null,
    homeUrl: /^https?:\/\//.test(env.DEVMOTER_HOME_URL ?? '') ? env.DEVMOTER_HOME_URL! : 'http://127.0.0.1:5178/',
    allowedHosts: [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, ...extraHosts],
  };
}

function loadSecurityToken(env: NodeJS.ProcessEnv): string {
  const direct = env.DEVMOTER_SECURITY_AGENT_TOKEN?.trim();
  if (direct) return direct;
  const file = env.DEVMOTER_SECURITY_AGENT_TOKEN_FILE;
  if (!file) return '';
  try {
    return readFileSync(file, 'utf8').trim();
  } catch {
    return '';
  }
}

function loadOrCreateToken(dataDir: string, name = 'access-token'): string {
  const file = join(dataDir, name);
  if (existsSync(file)) {
    const token = readFileSync(file, 'utf8').trim();
    if (token.length >= 32) return token;
  }
  const token = randomBytes(32).toString('base64url');
  writeFileSync(file, token + '\n', { mode: 0o600 });
  chmodSync(file, 0o600);
  return token;
}
