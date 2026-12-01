import { isIP } from "node:net";
import { isLoopbackHost } from "./loopback.ts";

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 8790;

export interface ServerConfig {
  host: string;
  port: number;
}

export class ConfigError extends Error {}

/**
 * HOME refuses to listen anywhere but loopback. There is deliberately no
 * override: remote access goes through a private reverse proxy (e.g.
 * Tailscale Serve) that terminates on 127.0.0.1.
 */
export function readServerConfig(env: NodeJS.ProcessEnv): ServerConfig {
  validateAuthStartupConfig(env);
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

export const ALLOWED_HOSTS_ENV = "DEVMOTER_HOME_ALLOWED_HOSTS";
export const HOME_AUTH_ENV = "DEVMOTER_HOME_AUTH";

/** Startup must fail rather than silently turning an auth typo into auth-off,
 * or naming proxy hosts that would expose an unauthenticated HOME. */
export function validateAuthStartupConfig(env: NodeJS.ProcessEnv): void {
  const auth = (env[HOME_AUTH_ENV] ?? "").trim();
  if (!["", "off", "required"].includes(auth)) {
    throw new ConfigError(`${HOME_AUTH_ENV} must be off or required.`);
  }
  const hasAllowedHosts = (env[ALLOWED_HOSTS_ENV] ?? "").split(",").some((host) => host.trim() !== "");
  if (hasAllowedHosts && auth !== "required") {
    throw new ConfigError(`${ALLOWED_HOSTS_ENV} requires ${HOME_AUTH_ENV}=required.`);
  }
}

const DNS_NAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/**
 * Extra Host header names a private reverse proxy on 127.0.0.1 forwards
 * (Tailscale Serve keeps the tailnet name, e.g. `pc.tailnet.ts.net`).
 * Exact DNS names only: no wildcards, ports or IP addresses.
 */
export function readAllowedHosts(env: NodeJS.ProcessEnv): ReadonlySet<string> {
  const hosts = new Set<string>();
  for (const entry of (env[ALLOWED_HOSTS_ENV] ?? "").split(",")) {
    const host = entry.trim().toLowerCase().replace(/\.$/, "");
    if (!host) continue;
    if (!DNS_NAME.test(host) || isIP(host) !== 0) {
      throw new ConfigError(`${ALLOWED_HOSTS_ENV} entry "${entry.trim()}" is not a DNS name.`);
    }
    hosts.add(host);
  }
  return hosts;
}
