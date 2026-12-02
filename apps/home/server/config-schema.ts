import {
  ConfigError,
  HOME_AUTH_ENV,
  readAllowedHosts,
  readServerConfig,
  type ServerConfig
} from "./config.ts";

export type HomeAuthMode = "off" | "required";

export interface HomeRuntimeConfig extends ServerConfig {
  authMode: HomeAuthMode;
  allowedHosts: ReadonlySet<string>;
  requestTimeoutMs: number;
  maxBodyBytes: number;
}

export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024; // 1 MiB
export const REQUEST_TIMEOUT_MS_ENV = "DEVMOTER_HOME_REQUEST_TIMEOUT_MS";
export const MAX_BODY_BYTES_ENV = "DEVMOTER_HOME_MAX_BODY_BYTES";

function readBoundedInteger(
  env: NodeJS.ProcessEnv,
  key: string,
  defaultValue: number,
  min: number,
  max: number
): number {
  const raw = env[key]?.trim();
  if (!raw) return defaultValue;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new ConfigError(`${key} must be an integer between ${min} and ${max}.`);
  }
  return parsed;
}

/**
 * Reads and validates the unified HOME server runtime configuration.
 * Fails closed on any invalid setting without exposing secret values.
 */
export function readHomeRuntimeConfig(env: NodeJS.ProcessEnv): HomeRuntimeConfig {
  const server = readServerConfig(env);
  const allowedHosts = readAllowedHosts(env);
  const rawAuth = (env[HOME_AUTH_ENV] ?? "").trim();
  const authMode: HomeAuthMode = rawAuth === "required" ? "required" : "off";

  const requestTimeoutMs = readBoundedInteger(
    env,
    REQUEST_TIMEOUT_MS_ENV,
    DEFAULT_REQUEST_TIMEOUT_MS,
    1_000,
    300_000
  );
  const maxBodyBytes = readBoundedInteger(
    env,
    MAX_BODY_BYTES_ENV,
    DEFAULT_MAX_BODY_BYTES,
    1024,
    16 * 1024 * 1024
  );

  return {
    ...server,
    authMode,
    allowedHosts,
    requestTimeoutMs,
    maxBodyBytes
  };
}
