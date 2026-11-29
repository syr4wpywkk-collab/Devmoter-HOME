import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isLoopbackHostname } from "../../../packages/wrapper-contracts/src/index.ts";

export interface WrapperConfig {
  host: string;
  port: number;
  dataDir: string;
  uiDist: string;
  appPortRange: [number, number];
  /** Free disk space required before a build starts. */
  minFreeBytes: number;
  maxBuildsKept: number;
}

const moduleRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));

export function loadConfig(env: NodeJS.ProcessEnv = process.env): WrapperConfig {
  const host = env.DEVMOTER_WRAPPER_HOST || "127.0.0.1";
  // Private by default: the Wrapper API never listens beyond loopback.
  if (!isLoopbackHostname(host)) throw new Error(`DEVMOTER_WRAPPER_HOST must be a loopback address, got ${host}`);
  const port = Number(env.DEVMOTER_WRAPPER_PORT || 8791);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("DEVMOTER_WRAPPER_PORT must be a TCP port");
  const range = (env.DEVMOTER_WRAPPER_APP_PORTS || "47100-47199").split("-").map(Number);
  const low = range[0] ?? NaN;
  const high = range[1] ?? NaN;
  if (!Number.isInteger(low) || !Number.isInteger(high) || low < 1024 || high > 65535 || low > high) throw new Error("DEVMOTER_WRAPPER_APP_PORTS must look like 47100-47199");
  const dataHome = env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  return {
    host,
    port,
    dataDir: resolve(env.DEVMOTER_WRAPPER_DATA_DIR || join(dataHome, "devmoter-home", "wrapper")),
    uiDist: resolve(env.DEVMOTER_WRAPPER_UI_DIST || join(moduleRoot, "..", "..", "apps", "wrapper", "dist")),
    appPortRange: [low, high],
    minFreeBytes: Number(env.DEVMOTER_WRAPPER_MIN_FREE_BYTES || 200 * 1024 * 1024),
    maxBuildsKept: 5
  };
}
