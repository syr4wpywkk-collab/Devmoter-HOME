import { isIP } from "node:net";

export const DEFAULT_ALLOWED_HOSTS = ["api.typesafe.ai", "opencode.ai", "openrouter.ai"];

const PRIVATE_V4 = [/^0\./, /^10\./, /^127\./, /^169\.254\./, /^172\.(1[6-9]|2\d|3[01])\./, /^192\.168\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./];

/**
 * Endpoint guard against SSRF: https only, no credentials, no IP literals or local names,
 * and the host must be on the allowlist (exact match or subdomain).
 */
export function assertAllowedEndpoint(endpoint: string, allowedHosts: string[] = DEFAULT_ALLOWED_HOSTS): URL {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error("endpoint is not a valid URL");
  }
  if (url.protocol !== "https:") throw new Error("endpoint must use https");
  if (url.username || url.password) throw new Error("endpoint must not embed credentials");
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (isIP(host) || PRIVATE_V4.some((r) => r.test(host))) throw new Error("endpoint must not be an IP address");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || !host.includes("."))
    throw new Error("endpoint must not be a local host name");
  if (!allowedHosts.some((h) => host === h || host.endsWith(`.${h}`))) throw new Error(`endpoint host ${host} is not on the allowlist`);
  if (url.port && url.port !== "443") throw new Error("endpoint must use the default https port");
  return url;
}
