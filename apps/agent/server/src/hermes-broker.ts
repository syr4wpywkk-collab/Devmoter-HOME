/**
 * `npm run hermes:broker -- gateway run`: starts modules/devagent/hermes with its providers
 * sent through the Security Agent's Secret Broker (see broker.ts).
 *
 *   DEVMOTER_SECURITY_AGENT_URL=http://127.0.0.1:8790
 *   DEVMOTER_SECURITY_AGENT_TOKEN_FILE=~/.devmoter/agent/security-agent-token
 *   DEVMOTER_BROKER_LEASES=anthropic=lease_xxx,openai-api=lease_yyy
 */
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configModelBaseUrl, hermesBrokerEnv, parseLeases, readToken } from './broker.ts';

const env = process.env;
const args = process.argv.slice(2);
const root = env.HERMES_HOME ?? join(homedir(), '.hermes');
const flag = args.findIndex((a) => a === '-p' || a === '--profile' || a.startsWith('--profile='));
const profile = flag < 0 ? null : args[flag].startsWith('--profile=') ? args[flag].slice('--profile='.length) : (args[flag + 1] ?? '');
// With -p Hermes reads that profile only. Without it a saved `profile use` or the multiplex gateway
// can serve any profile, so every one is checked.
const homes =
  profile === null
    ? [root, ...(existsSync(join(root, 'profiles')) ? readdirSync(join(root, 'profiles'), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => join(root, 'profiles', d.name)) : [])]
    : [profile === 'default' ? root : join(root, 'profiles', profile)];
const files = (name: string) => homes.map((h) => join(h, name)).filter((p) => existsSync(p)).map((p) => readFileSync(p, 'utf8'));
const read = (name: string) => files(name).join('\n');
const result = hermesBrokerEnv(env, {
  securityAgentUrl: env.DEVMOTER_SECURITY_AGENT_URL ?? '',
  token: readToken(env),
  leases: parseLeases(env.DEVMOTER_BROKER_LEASES ?? ''),
  hermesDotenv: read('.env'),
  // In profile mode Hermes falls back to the root auth.json, so the root is always checked.
  hermesAuth: [...new Set([root, ...homes])].map((h) => join(h, 'auth.json')).filter((p) => existsSync(p)).map((p) => readFileSync(p, 'utf8')),
  // Each config.yaml is its own document: the first profile's empty base_url must not hide a later one.
  hermesConfig: files('config.yaml').find((c) => configModelBaseUrl(c)) ?? '',
});
if (!result.ok) {
  console.error(`Secret Broker: ${result.error}. Hermes was not started.`);
  process.exit(1);
}
const hermes = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'modules', 'devagent', 'hermes');
const child = spawn(hermes, args, { env: result.env, stdio: 'inherit' });
child.on('exit', (code, signal) => process.exit(signal ? 1 : (code ?? 1)));
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => child.kill(sig));
