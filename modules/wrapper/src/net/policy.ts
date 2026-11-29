import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";

export type AddressClass = "loopback" | "private" | "link-local" | "unspecified" | "multicast" | "reserved" | "public";

function ipv4Class(ip: string): AddressClass {
  const parts = ip.split(".").map(Number);
  const a = parts[0] ?? 0;
  const b = parts[1] ?? 0;
  if (a === 127) return "loopback";
  if (a === 0) return "unspecified";
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) return "private";
  if (a === 169 && b === 254) return "link-local";
  if (a >= 224 && a <= 239) return "multicast";
  if (a >= 240 || (a === 192 && b === 0 && parts[2] === 0) || (a === 198 && (b === 18 || b === 19))) return "reserved";
  return "public";
}

export function classifyAddress(address: string): AddressClass {
  const ip = address.replace(/^\[|\]$/g, "").toLowerCase();
  const version = isIP(ip);
  if (version === 4) return ipv4Class(ip);
  if (version !== 6) return "reserved";
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped?.[1]) return ipv4Class(mapped[1]);
  if (ip === "::1") return "loopback";
  if (ip === "::") return "unspecified";
  if (/^fe[89ab]/.test(ip)) return "link-local";
  if (/^f[cd]/.test(ip)) return "private";
  if (ip.startsWith("ff")) return "multicast";
  if (ip.startsWith("::ffff:") || ip.startsWith("64:ff9b:") || ip.startsWith("2001:db8:")) return "reserved";
  return "public";
}

export interface NetworkPolicy {
  /** The user's own services on loopback or a private LAN. Off by default. */
  allowPrivateNetwork: boolean;
}

export function addressAllowed(address: string, policy: NetworkPolicy): boolean {
  const kind = classifyAddress(address);
  if (kind === "public") return true;
  if (kind === "loopback" || kind === "private") return policy.allowPrivateNetwork;
  // Link-local (cloud metadata), multicast, unspecified and reserved are never reachable.
  return false;
}

export class NetworkPolicyError extends Error {}

export interface SafeFetchOptions extends NetworkPolicy {
  maxBytes?: number;
  timeoutMs?: number;
  maxRedirects?: number;
  accept?: string;
  headers?: Record<string, string>;
}

export interface SafeFetchResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  finalUrl: string;
  truncated: boolean;
  redirects: string[];
}

function guardedLookup(policy: NetworkPolicy) {
  return (hostname: string, options: { all?: boolean } | number, callback: (...args: unknown[]) => void) => {
    dnsLookup(hostname, { all: true }, (error, addresses: LookupAddress[]) => {
      if (error) return callback(error);
      const blocked = addresses.find((entry) => !addressAllowed(entry.address, policy));
      if (blocked || addresses.length === 0) {
        return callback(new NetworkPolicyError(`${hostname} resolves to a ${blocked ? classifyAddress(blocked.address) : "missing"} address, which this request may not reach`));
      }
      const wantsAll = typeof options === "object" && options?.all;
      if (wantsAll) return callback(null, addresses);
      const first = addresses[0] as LookupAddress;
      return callback(null, first.address, first.family);
    });
  };
}

/** HTTP(S) GET that enforces the network policy on every hop, including the address actually connected. */
export async function safeFetch(rawUrl: string, options: SafeFetchOptions): Promise<SafeFetchResult> {
  const maxBytes = options.maxBytes ?? 1024 * 1024;
  const maxRedirects = options.maxRedirects ?? 3;
  const redirects: string[] = [];
  let current = new URL(rawUrl);
  for (let hop = 0; ; hop++) {
    if (current.protocol !== "https:" && current.protocol !== "http:") throw new NetworkPolicyError(`unsupported scheme ${current.protocol}`);
    if (current.username || current.password) throw new NetworkPolicyError("URLs with embedded credentials are refused");
    const literal = current.hostname.replace(/^\[|\]$/g, "");
    if (isIP(literal) && !addressAllowed(literal, options)) throw new NetworkPolicyError(`${literal} is a ${classifyAddress(literal)} address, which this request may not reach`);
    const result = await requestOnce(current, options, maxBytes);
    const location = result.headers.location;
    if (result.status >= 300 && result.status < 400 && location) {
      if (hop >= maxRedirects) throw new NetworkPolicyError("too many redirects");
      current = new URL(location, current);
      redirects.push(current.toString());
      continue;
    }
    return { ...result, finalUrl: current.toString(), redirects };
  }
}

function requestOnce(url: URL, options: SafeFetchOptions, maxBytes: number): Promise<Omit<SafeFetchResult, "finalUrl" | "redirects">> {
  const transport = url.protocol === "https:" ? https : http;
  return new Promise((resolvePromise, reject) => {
    const req = transport.request(url, {
      method: "GET",
      lookup: guardedLookup(options) as never,
      timeout: options.timeoutMs ?? 10_000,
      headers: {
        "user-agent": "DevMoter-Wrapper-Analyzer/0.1 (+self-hosted)",
        accept: options.accept ?? "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.5",
        ...options.headers
      }
    }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let truncated = false;
      res.on("data", (chunk: Buffer) => {
        if (truncated) return;
        size += chunk.length;
        if (size > maxBytes) {
          truncated = true;
          chunks.push(chunk.subarray(0, chunk.length - (size - maxBytes)));
          res.destroy();
          resolvePromise({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8"), truncated });
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => {
        if (!truncated) resolvePromise({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8"), truncated });
      });
      res.on("error", (error) => { if (!truncated) reject(error); });
    });
    req.on("timeout", () => req.destroy(new Error("request timed out")));
    req.on("error", reject);
    req.end();
  });
}
