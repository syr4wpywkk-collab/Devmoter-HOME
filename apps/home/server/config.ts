import { isLoopbackHost } from "./loopback.ts";

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 8790;

export interface ServerConfig {
  host: string;
  port: number;
}

export class ConfigError extends Error {}

/**
 * HOME has no authentication yet, so it refuses to listen anywhere but loopback.
 * There is deliberately no override: remote access goes through a private
 * reverse proxy (e.g. Tailscale Serve) that terminates on 127.0.0.1.
 */
export function readServerConfig(env: NodeJS.ProcessEnv): ServerConfig {
  const host = (env.DEVMOTER_HOME_HOST?.trim() || DEFAULT_HOST).replace(/^\[(.*)\]$/, "$1");
  if (!isLoopbackHost(host)) {
    throw new ConfigError(`DEVMOTER_HOME_HOST=${host} is not a loopback address; HOME only binds to loopback.`);
  }
  const rawPort = env.DEVMOTER_HOME_PORT?.trim();
  const port = rawPort ? Number(rawPort) : DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError(`DEVMOTER_HOME_PORT=${rawPort} is not a valid TCP port.`);
  }
  return { host, port };
}
