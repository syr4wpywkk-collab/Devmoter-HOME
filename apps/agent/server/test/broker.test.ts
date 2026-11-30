import { describe, expect, it } from 'vitest';
import { configModelBaseUrl, dotenvKeys, HERMES_PROVIDERS, hermesBrokerEnv, parseLeases, storedCredentials } from '../src/broker.ts';

const opts = { securityAgentUrl: 'http://127.0.0.1:8790', token: 'svc-token', leases: { anthropic: 'lease_abc', 'openai-api': 'lease_def' } };

describe('Hermes Secret Broker env', () => {
  it('points each brokered provider at the forward proxy and drops its plaintext keys', () => {
    const r = hermesBrokerEnv({ ANTHROPIC_API_KEY: 'sk-ant-real', ANTHROPIC_TOKEN: 'tok', OPENAI_API_KEY: 'sk-real', PATH: '/bin' }, opts);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:8790/v1/broker/forward/lease_abc');
    expect(r.env.OPENAI_BASE_URL).toBe('http://127.0.0.1:8790/v1/broker/forward/lease_def/v1');
    expect(r.env.ANTHROPIC_API_KEY).toBe('svc-token');
    expect(r.env.OPENAI_API_KEY).toBe('svc-token');
    expect(r.env.ANTHROPIC_TOKEN).toBeUndefined();
    expect(r.env.PATH).toBe('/bin');
    expect(JSON.stringify(r.env)).not.toMatch(/sk-ant-real|sk-real|"tok"/);
  });

  it('refuses rather than falling back to a plaintext key', () => {
    const bad: Parameters<typeof hermesBrokerEnv>[1][] = [
      { ...opts, securityAgentUrl: 'https://agent.example.com' },
      { ...opts, securityAgentUrl: 'http://10.0.0.2:8790' },
      { ...opts, token: '' },
      { ...opts, leases: {} },
      { ...opts, leases: { anthropic: 'nope' } },
      { ...opts, leases: { unknown: 'lease_abc' } },
      { ...opts, hermesDotenv: 'FOO=1\nexport ANTHROPIC_API_KEY="sk-ant-real"\n' },
    ];
    for (const o of bad) expect(hermesBrokerEnv({}, o).ok).toBe(false);
    for (const hermesDotenv of ['OPENAI_API_KEY=\n', 'OPENAI_BASE_URL=https://mirror.example/v1\n', "'OPENAI_BASE_URL'=https://m\n", ' export "OPENAI_API_KEY" = x\n'])
      expect(hermesBrokerEnv({}, { ...opts, hermesDotenv }).ok).toBe(false);
    expect(hermesBrokerEnv({}, { ...opts, hermesDotenv: '# OPENAI_API_KEY=x\nXAI_API_KEY=x\n' }).ok).toBe(true);
    expect(hermesBrokerEnv({}, { ...opts, securityAgentUrl: 'http://[::1]:8790' }).ok).toBe(true);
  });

  it('refuses when config.yaml pins model.base_url', () => {
    const pinned = 'model:\n  provider: openrouter\n  base_url: "https://mirror.example/v1"  # mirror\nagent:\n  x: 1\n';
    expect(configModelBaseUrl(pinned)).toBe('https://mirror.example/v1');
    expect(hermesBrokerEnv({}, { ...opts, hermesConfig: pinned }).ok).toBe(false);
    for (const free of ['model:\n  provider: openrouter\n  base_url: ""\n', 'model:\n  default: x\nauxiliary:\n  base_url: https://other\n', '# model:\n#   base_url: x\n'])
      expect(hermesBrokerEnv({}, { ...opts, hermesConfig: free }).ok).toBe(true);
  });

  it('refuses when auth.json holds credentials Hermes would pick instead of the Broker token', () => {
    const slug = Object.keys(opts.leases)[0];
    const keyVar = HERMES_PROVIDERS[slug].keyVars[0];
    const auth = (rows: unknown[], providers: Record<string, unknown> = {}) => JSON.stringify({ credential_pool: { [slug]: rows }, providers });
    // Hermes saves env rows without the value (secret_fingerprint only) and re-reads the variable.
    const own = { source: `env:${keyVar}`, secret_fingerprint: 'sha256:0123456789abcdef' };
    expect(hermesBrokerEnv({}, { ...opts, hermesAuth: [auth([own, { source: `env:${keyVar}_2` }])] }).ok).toBe(true);
    expect(hermesBrokerEnv({}, { ...opts, hermesAuth: [`\uFEFF${auth([own])}`] }).ok).toBe(true);
    expect(hermesBrokerEnv({}, { ...opts, hermesAuth: [auth([{ ...own, access_token: opts.token }])] }).ok).toBe(true);
    expect(hermesBrokerEnv({}, { ...opts, hermesAuth: [auth([]), JSON.stringify({ credential_pool: { other: [{ source: 'manual' }] } })] }).ok).toBe(true);
    for (const bad of [
      [auth([own, { source: 'manual', label: 'work' }])],
      [auth([{ source: 'env:OTHER_KEY' }])],
      [auth([{ source: `env:${keyVar}`, access_token: 'sk-real' }])],
      [auth([{ source: `env:${keyVar}_2`, refresh_token: 'rt-real' }])],
      [auth([{ source: 'claude_code' }])],
      [auth([], { [slug]: { access_token: 'x' } })],
      ['{not json'],
    ]) {
      const r = hermesBrokerEnv({}, { ...opts, hermesAuth: bad });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toContain(`hermes auth remove ${slug}`);
    }
    expect(storedCredentials(auth([{ source: 'manual', label: 'work' }]), slug, [keyVar], opts.token)).toEqual(['manual (work)']);
  });

  it('drops numbered pool keys from the environment and refuses them in .env', () => {
    const r = hermesBrokerEnv({ OPENAI_API_KEY_2: 'sk-real', OPENAI_API_KEY_X: 'keep' }, opts);
    expect(r.ok && r.env.OPENAI_API_KEY_2).toBeUndefined();
    expect(r.ok && r.env.OPENAI_API_KEY_X).toBe('keep');
    expect(hermesBrokerEnv({}, { ...opts, hermesDotenv: 'OPENAI_API_KEY_3=sk-real\n' }).ok).toBe(false);
  });

  it('parses lease specs and dotenv files', () => {
    expect(parseLeases(' anthropic=lease_a , openai-api=lease_b,')).toEqual({ anthropic: 'lease_a', 'openai-api': 'lease_b' });
    expect([...dotenvKeys('A=1\nB=\n# C=1\nexport D=x\n')]).toEqual(['A', 'B', 'D']);
  });
});
