import type { IncomingMessage, ServerResponse } from "node:http";
import { isAllowedHostHeader } from "./loopback.ts";

export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'"
].join("; ");

export function applySecurityHeaders(res: ServerResponse, options: { csp: boolean }): void {
  if (options.csp) res.setHeader("Content-Security-Policy", CONTENT_SECURITY_POLICY);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()");
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}

/** Rejects requests whose Host header is not a loopback name (DNS rebinding guard). */
export function rejectForeignHost(req: IncomingMessage, res: ServerResponse, allowedHosts?: ReadonlySet<string>): boolean {
  if (isAllowedHostHeader(req.headers.host, allowedHosts)) return false;
  sendJson(res, 421, { error: "misdirected-request" });
  return true;
}
