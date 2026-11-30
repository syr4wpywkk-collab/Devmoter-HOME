import { isIP } from "node:net";

export function isLoopbackHost(host: string): boolean {
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (bare === "localhost") return true;
  if (isIP(bare) === 4) return bare.split(".")[0] === "127";
  if (isIP(bare) === 6) return bare === "::1";
  return false;
}

/** Parses a module base URL; returns null unless it is plain http(s) on a loopback host without credentials. */
export function parseLoopbackUrl(value: string | undefined): URL | null {
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  if (!isLoopbackHost(url.hostname)) return null;
  return url;
}

const NO_EXTRA_HOSTS: ReadonlySet<string> = new Set();

/** Host header check against DNS rebinding: only loopback names and explicitly configured proxy names are served. */
export function isAllowedHostHeader(header: string | undefined, allowedHosts: ReadonlySet<string> = NO_EXTRA_HOSTS): boolean {
  if (!header) return false;
  let hostname: string;
  try {
    hostname = new URL(`http://${header}`).hostname;
  } catch {
    return false;
  }
  return isLoopbackHost(hostname) || allowedHosts.has(hostname.replace(/\.$/, ""));
}
