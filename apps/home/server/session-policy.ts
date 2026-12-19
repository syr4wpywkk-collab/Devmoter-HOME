import { HOME_API_PREFIX } from "@devmoter/contracts";

/**
 * Canonical HOME auth cookie policy (#494).
 *
 * Cookies ignore ports, so the API path keeps a HOME session scoped to this
 * HOME instance instead of colliding with another one on the same host.
 * Secure is added only for HTTPS requests (never inferred from the body).
 */
export const HOME_SESSION_COOKIE_PATH = `${HOME_API_PREFIX}/`;
export const HOME_SESSION_COOKIE_ATTRIBUTES = "HttpOnly; SameSite=Strict";
export const HOME_DEVICE_MAX_AGE_S = 400 * 24 * 60 * 60;
export const HOME_TRUSTED_MAX_AGE_S = 30 * 24 * 60 * 60;

/** RFC 6265 caps Max-Age at a 32-bit signed integer. */
const MAX_AGE_S = 2_147_483_647;

/** Seconds until the session expiry, never negative and never past the Max-Age cap. */
export function homeSessionMaxAge(expiresAt: string, now = Date.now()): number {
  const expires = Date.parse(expiresAt);
  if (Number.isNaN(expires)) return 0;
  const seconds = Math.floor((expires - now) / 1000);
  return Math.max(0, Math.min(seconds, MAX_AGE_S));
}

/** One cookie serialisation for session, device, trusted-device and clearing cookies.
 * A different path is only used to clear a stale same-name cookie left at `Path=/`. */
export function homeCookieHeader(name: string, value: string, maxAge: number, secure: boolean, path: string = HOME_SESSION_COOKIE_PATH): string {
  const age = Number.isFinite(maxAge) ? Math.max(0, Math.min(Math.floor(maxAge), MAX_AGE_S)) : 0;
  return `${name}=${value}; Path=${path}; ${HOME_SESSION_COOKIE_ATTRIBUTES}; Max-Age=${age}${secure ? "; Secure" : ""}`;
}
