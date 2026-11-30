/**
 * Secret Broker for the Hermes engine. Hermes keeps provider keys in its own `.env`; with a
 * Broker lease per provider it is started with that provider's base URL pointing at the
 * Security Agent's forward proxy and the Hermes service token as its "key". The Agent drops
 * the token, adds the leased value, and sends only to the lease's destination, so Hermes never
 * holds the provider key.
 */
import { readFileSync } from 'node:fs';

export interface HermesProvider {
  baseUrlVar: string;
  keyVars: string[];
  upstream: string;
}

/** Hermes provider slug → the variables Hermes reads for it (hermes_cli/auth.py). */
export const HERMES_PROVIDERS: Record<string, HermesProvider> = {
  'openai-api': { baseUrlVar: 'OPENAI_BASE_URL', keyVars: ['OPENAI_API_KEY'], upstream: 'https://api.openai.com/v1' },
  anthropic: {
    baseUrlVar: 'ANTHROPIC_BASE_URL',
    keyVars: ['ANTHROPIC_API_KEY', 'ANTHROPIC_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'],
    upstream: 'https://api.anthropic.com',
  },
  openrouter: { baseUrlVar: 'OPENROUTER_BASE_URL', keyVars: ['OPENROUTER_API_KEY'], upstream: 'https://openrouter.ai/api/v1' },
  deepseek: { baseUrlVar: 'DEEPSEEK_BASE_URL', keyVars: ['DEEPSEEK_API_KEY'], upstream: 'https://api.deepseek.com/v1' },
  xai: { baseUrlVar: 'XAI_BASE_URL', keyVars: ['XAI_API_KEY'], upstream: 'https://api.x.ai/v1' },
};

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const LEASE = /^lease_[A-Za-z0-9]{1,128}$/;

export type BrokerEnv = { ok: true; env: Record<string, string> } | { ok: false; error: string };

/** `"anthropic=lease_a,openai-api=lease_b"` → `{ anthropic: 'lease_a', ... }`. */
export function parseLeases(spec: string): Record<string, string> {
  const leases: Record<string, string> = {};
  for (const part of spec.split(',').map((p) => p.trim()).filter(Boolean)) {
    const at = part.indexOf('=');
    leases[at < 0 ? part : part.slice(0, at).trim()] = at < 0 ? '' : part.slice(at + 1).trim();
  }
  return leases;
}

/** Names a dotenv text assigns, empty values included (Hermes loads `.env` over the environment). */
export function dotenvKeys(text: string): Set<string> {
  const keys = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?(?:'([^']*)'|"([^"]*)"|([^\s=#'"]+))\s*=/.exec(line);
    if (m) keys.add(m[1] ?? m[2] ?? m[3]);
  }
  return keys;
}

/** `model.base_url` in a Hermes config.yaml (Hermes prefers it over `<PROVIDER>_BASE_URL`). */
export function configModelBaseUrl(yaml: string): string {
  let inModel = false;
  for (const line of yaml.split(/\r?\n/)) {
    if (/^\s*(#|$)/.test(line)) continue;
    if (!/^\s/.test(line)) {
      inModel = /^model\s*:/.test(line);
      continue;
    }
    const m = inModel && /^\s+base_url\s*:\s*(.*?)\s*(?:#.*)?$/.exec(line);
    if (m) return m[1].replace(/^(["'])(.*)\1$/, '$2').trim();
  }
  return '';
}

/**
 * The environment Hermes runs with. Refuses (never falls back to a plaintext key) when the
 * Agent URL is not loopback http, the token or a lease id is missing or malformed, a provider
 * is unknown, `config.yaml` sets `model.base_url`, or Hermes's own `.env` assigns a brokered provider's key or base URL (even empty).
 */
/**
 * Credentials Hermes keeps in an auth.json for `provider` that it could pick instead of the
 * Broker token: pool rows (`hermes auth add`, OAuth, seeded files) and per-provider OAuth state.
 * `env:<VAR>` rows are allowed for the provider's own key variables: Hermes stores them without
 * the value and re-reads the variable, which the launcher sets to the token or removes. Older
 * Hermes saved the value too; a row still holding anything but the token is refused.
 */
export function storedCredentials(authJson: string, provider: string, keyVars: string[], token: string): string[] {
  let store: unknown;
  try {
    // Hermes reads auth.json as utf-8-sig.
    store = JSON.parse(authJson.replace(/^\uFEFF/, ''));
  } catch {
    return ['an unreadable auth.json'];
  }
  const rec = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
  const found: string[] = [];
  const rows = rec(rec(store).credential_pool)[provider];
  for (const row of Array.isArray(rows) ? rows : []) {
    const r = rec(row);
    const source = typeof r.source === 'string' ? r.source : 'unknown';
    const valued = Object.entries(r).some(([k, v]) => /(?:^|_)(?:token|key|secret)$/.test(k) && typeof v === 'string' && v !== '' && v !== token);
    if (source.startsWith('env:') && isKeyVar(source.slice(4), keyVars) && !valued) continue;
    found.push(typeof r.label === 'string' && r.label ? `${source} (${r.label})` : source);
  }
  if (rec(store).providers && provider in rec(rec(store).providers)) found.push('saved sign-in');
  return found;
}

/** `OPENAI_API_KEY`, and the `OPENAI_API_KEY_2`, `_3`, ... Hermes adds to the pool. */
const isKeyVar = (name: string, keyVars: string[]) => keyVars.some((k) => name === k || new RegExp(`^${k}_\\d+$`).test(name));

export function hermesBrokerEnv(
  base: NodeJS.ProcessEnv,
  opts: { securityAgentUrl: string; token: string; leases: Record<string, string>; hermesDotenv?: string; hermesConfig?: string; hermesAuth?: string[] },
): BrokerEnv {
  let agent: URL;
  try {
    agent = new URL(opts.securityAgentUrl);
  } catch {
    return { ok: false, error: 'invalid security agent url' };
  }
  if (agent.protocol !== 'http:' || !LOOPBACK.has(agent.hostname)) return { ok: false, error: 'the security agent url must be loopback http' };
  if (!opts.token) return { ok: false, error: 'no service token' };
  const entries = Object.entries(opts.leases);
  if (!entries.length) return { ok: false, error: 'no leases' };
  if (configModelBaseUrl(opts.hermesConfig ?? '')) return { ok: false, error: 'model.base_url in the Hermes config.yaml would bypass the Broker; remove it' };
  const stored = dotenvKeys(opts.hermesDotenv ?? '');
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined) env[k] = v;
  for (const [slug, lease] of entries) {
    const p = HERMES_PROVIDERS[slug];
    if (!p) return { ok: false, error: `unknown provider ${slug}` };
    if (!LEASE.test(lease)) return { ok: false, error: `invalid lease id for ${slug}` };
    const kept = [...stored].find((k) => k === p.baseUrlVar || isKeyVar(k, p.keyVars));
    if (kept) return { ok: false, error: `${kept} is set in the Hermes .env and would replace the Broker's; remove it` };
    const saved = (opts.hermesAuth ?? []).flatMap((a) => storedCredentials(a, slug, p.keyVars, opts.token));
    if (saved.length) {
      return {
        ok: false,
        error: `Hermes has saved ${slug} credentials it would use instead of the Broker: ${saved.join(', ')}; list them with \`hermes auth list ${slug}\` and remove each with \`hermes auth remove ${slug} <number>\` (add -p <profile> for a profile)`,
      };
    }
    for (const k of Object.keys(env)) if (isKeyVar(k, p.keyVars)) delete env[k];
    env[p.baseUrlVar] = `${agent.origin}/v1/broker/forward/${lease}${new URL(p.upstream).pathname.replace(/\/+$/, '')}`;
    env[p.keyVars[0]] = opts.token;
  }
  return { ok: true, env };
}

export function readToken(env: NodeJS.ProcessEnv): string {
  if (env.DEVMOTER_SECURITY_AGENT_TOKEN) return env.DEVMOTER_SECURITY_AGENT_TOKEN.trim();
  if (env.DEVMOTER_SECURITY_AGENT_TOKEN_FILE) return readFileSync(env.DEVMOTER_SECURITY_AGENT_TOKEN_FILE, 'utf8').trim();
  return '';
}
