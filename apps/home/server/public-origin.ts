import type { IncomingMessage } from "node:http";
import { isLoopbackHost } from "./loopback.ts";

/** HOME's supported public transport: loopback HTTP, configured remote HTTPS.
 * Host allowlisting is performed by the enclosing HOME router.
 * Do not infer authority or scheme from client-supplied forwarding headers. */
export function homePublicOrigin(req: Pick<IncomingMessage, "headers">): string | null {
  const host = req.headers.host;
  if (!host || /[\/\\@\s?#]/.test(host)) return null;
  try {
    const parsed = new URL("http://" + host);
    return new URL((isLoopbackHost(parsed.hostname) ? "http://" : "https://") + host).origin;
  } catch { return null; }
}

export function matchesHomeBrowserOrigin(req: Pick<IncomingMessage, "headers">, allowMissingOrigin = false): boolean {
  const expected = homePublicOrigin(req);
  if (!expected) return false;
  const site = req.headers["sec-fetch-site"];
  if (site !== undefined && site !== "same-origin" && site !== "none") return false;
  const origin = req.headers.origin;
  return origin === expected || (origin === undefined && allowMissingOrigin);
}

export function isJsonRequest(req: Pick<IncomingMessage, "headers">): boolean {
  return req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() === "application/json";
}
