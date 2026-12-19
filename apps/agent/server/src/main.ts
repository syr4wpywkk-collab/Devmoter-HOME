import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AuditLog } from './audit.ts';
import { loadConfig } from './config.ts';
import { HermesEngine } from './engines/hermes.ts';
import { MockEngine } from './engines/mock.ts';
import { createApp } from './http.ts';
import { HttpSecurityAgent, UnconfiguredSecurityAgent, createHomeDelegationAuthorizer } from './policy/security.ts';
import { RunSupervisor } from './runs.ts';
import { ResourceStore } from './resources.ts';
import { SettingsStore } from './settings.ts';

const config = loadConfig();
const here = dirname(fileURLToPath(import.meta.url));
const builtUi = join(here, '..', '..', 'dist');
const engine = config.engine === 'mock' ? new MockEngine() : new HermesEngine(config.hermesUrl, config.hermesKey);
const security = config.securityAgentUrl ? new HttpSecurityAgent(config.securityAgentUrl, config.securityAgentToken) : new UnconfiguredSecurityAgent();
const audit = new AuditLog(config.dataDir);
const runs = new RunSupervisor(engine, security, audit, undefined, config.dataDir);
const app = createApp({
  engine,
  runs,
  security,
  audit,
  settings: new SettingsStore(config.dataDir),
  resources: new ResourceStore(config.dataDir),
  accessToken: config.accessToken,
  authorizeHomeDelegation: config.homeSso && config.securityAgentUrl ? createHomeDelegationAuthorizer(config.securityAgentUrl, config.homeSsoOwner) : undefined,
  allowedHosts: config.allowedHosts,
  homeUrl: config.homeUrl,
  staticDir: config.staticDir ?? (existsSync(builtUi) ? builtUi : null),
});

app.listen(config.port, config.host, () => {
  console.log(`DevMoter Agent listening on http://${config.host}:${config.port} (engine: ${engine.id})`);
  console.log(`Access token file: ${join(config.dataDir, 'access-token')}`);
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    setTimeout(() => process.exit(0), 5000).unref();
    void runs.shutdown().then(() => app.close(() => process.exit(0)));
  });
}
