// Fixed first-party mount namespace for #275. No transport or auth bypass.
export const FAST_HOME_MOUNT = "/apps/fast/";
export const FAST_HOME_API = "/api/home/v1/workspaces/fast-ui/";

export function isFastHomeMounted(pathname = globalThis.location?.pathname ?? "/") {
  return pathname === FAST_HOME_MOUNT.slice(0, -1) || pathname.startsWith(FAST_HOME_MOUNT);
}

export function fastAppPath(path, pathname = globalThis.location?.pathname ?? "/") {
  if (!isFastHomeMounted(pathname)) return path;
  if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//") ||
      /[\\\u0000-\u001f\u007f]/.test(path)) throw new TypeError("Expected a FAST root-relative path");
  const raw = path.split(/[?#]/, 1)[0];
  if (/%(?![a-f0-9]{2})|%(?:2f|5c|25|00)/i.test(raw) ||
      raw.split("/").some(part => {
        const decoded = decodeURIComponent(part);
        return decoded === "." || decoded === ".." || /[\u0000-\u001f\u007f]/.test(decoded);
      })) throw new TypeError("Invalid FAST path");
  if (raw === FAST_HOME_MOUNT.slice(0, -1) || raw.startsWith(FAST_HOME_MOUNT)) {
    throw new TypeError("Expected an unmounted FAST path");
  }
  if (raw.startsWith(FAST_HOME_API)) throw new TypeError("Expected an unmounted FAST API path");
  if (raw.startsWith("/api/")) return FAST_HOME_API + path.slice("/api/".length);
  return FAST_HOME_MOUNT.slice(0, -1) + path;
}

export function fastWebSocketUrl(path, location = globalThis.location) {
  const url = new URL(fastAppPath(path, location.pathname), location.origin);
  if (url.origin !== location.origin || (url.protocol !== "http:" && url.protocol !== "https:")) throw new TypeError("Unsupported FAST origin");
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.href;
}
