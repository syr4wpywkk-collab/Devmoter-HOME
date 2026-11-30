/**
 * `npm run hermes:broker -- gateway run`: starts modules/devagent/hermes with its providers
 * sent through the Security Agent's Secret Broker (see broker.ts).
 *
 *   DEVMOTER_SECURITY_AGENT_URL=http://127.0.0.1:8790
 *   DEVMOTER_SECURITY_AGENT_TOKEN_FILE=~/.devmoter/agent/security-agent-token
 *   DEVMOTER_BROKER_LEASES=anthropic=lease_xxx,openai-api=lease_yyy
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hermesBrokerEnv, parseLeases, readToken } from './broker.ts';

const env = process.env;
const hermesHome = env.HERMES_HOME ?? join(homedir(), '.hermes');
const dotenv = join(hermesHome, '.env');
const config = join(hermesHome, 'config.yaml');
const result = hermesBrokerEnv(env, {
  securityAgentUrl: env.DEVMOTER_SECURITY_AGENT_URL ?? '',
  token: readToken(env),
  leases: parseLeases(env.DEVMOTER_BROKER_LEASES ?? ''),
  hermesDotenv: existsSync(dotenv) ? readFileSync(dotenv, 'utf8') : '',
  hermesConfig: existsSync(config) ? readFileSync(config, 'utf8') : '',
});
if (!result.ok) {
  console.error(`Secret Broker: ${result.error}. Hermes was not started.`);
  process.exit(1);
}
const hermes = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'modules', 'devagent', 'hermes');
const child = spawn(hermes, process.argv.slice(2), { env: result.env, stdio: 'inherit' });
child.on('exit', (code, signal) => process.exit(signal ? 1 : (code ?? 1)));
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => child.kill(sig));
