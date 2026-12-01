import { readFile, stat } from "node:fs/promises";

export const HOME_SERVICE_TOKEN_FILE_ENV = "DEVMOTER_HOME_SERVICE_TOKEN_FILE";
const TOKEN_SHAPE = /^dsasvc_[0-9a-f]{64}$/;

/**
 * Reads the service:home credential used only for server-to-server module calls.
 * Distribution is explicit: without this file HOME does not try to exercise
 * service-token-protected module capabilities. The exact dsasvc_ wire shape is
 * required so an owner API token or another opaque bearer value is never
 * silently reused as HOME's service identity. The value is never returned in
 * an API response or written to a log.
 */
export async function readHomeServiceToken(env: NodeJS.ProcessEnv): Promise<string | null> {
  const file = env[HOME_SERVICE_TOKEN_FILE_ENV]?.trim();
  if (!file) return null;
  try {
    if (process.platform !== "win32") {
      const info = await stat(file);
      if (!info.isFile() || (info.mode & 0o077) !== 0) return null;
    }
    const token = (await readFile(file, "utf8")).trim();
    return TOKEN_SHAPE.test(token) ? token : null;
  } catch {
    return null;
  }
}
