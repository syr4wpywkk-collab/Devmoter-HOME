import type { NavSection } from "@devmoter/contracts";

export const NAV_SECTIONS: readonly NavSection[] = [
  "home",
  "development",
  "agent",
  "database",
  "office",
  "mathematics",
  "security",
  "projects",
  "activity",
  "settings",
  "help"
];

export function parseRoute(hash: string): NavSection {
  const name = hash.replace(/^#\/?/, "").split(/[/?]/)[0] ?? "";
  return (NAV_SECTIONS as readonly string[]).includes(name) ? (name as NavSection) : "home";
}

export const routeHref = (section: NavSection) => `#/${section}`;

// History state keeps internal screen switches on the same public URL.
export const ROUTE_STATE_KEY = "devmoterHomeRoute";

export function routeFromHistory(hash: string, state: unknown): NavSection {
  if (hash) return parseRoute(hash);
  const saved = state && typeof state === "object" ? (state as Record<string, unknown>)[ROUTE_STATE_KEY] : null;
  return typeof saved === "string" && (NAV_SECTIONS as readonly string[]).includes(saved) ? saved as NavSection : "home";
}

export function routeFromLink(href: string): NavSection | null {
  return NAV_SECTIONS.find(section => routeHref(section) === href) ?? null;
}

/** A loopback service URL is only useful from a loopback HOME browser.
 * Remote clients must use HOME's native screens until the module UI is integrated. */
export function localModuleLink(openUrl: string | null | undefined, homeHostname: string): string | null {
  if (!openUrl || !isBrowserLoopback(homeHostname)) return null;
  try {
    const url = new URL(openUrl);
    return (url.protocol === "http:" || url.protocol === "https:") &&
      !url.username && !url.password && isBrowserLoopback(url.hostname) ? url.href : null;
  } catch { return null; }
}

function isBrowserLoopback(host: string): boolean {
  return host === "localhost" || host === "[::1]" || host === "::1" ||
    /^127(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/.test(host);
}

/** Native FAST runs at its own hostname (cookies are not isolated by port). */
export function nativeFastLink(report: { state: string; openUrl?: string | null; nativeWorkspaceUrl?: string } | undefined, homeHostname: string): string | null {
  if (report?.state !== "running") return null;
  const local = localModuleLink(report.openUrl, homeHostname);
  if (local) return local;
  try {
    const url = new URL(report.nativeWorkspaceUrl ?? "");
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    return url.protocol === "https:" && !url.username && !url.password &&
      url.pathname === "/" && !url.search && !url.hash &&
      /^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/i.test(host) &&
      host !== homeHostname.toLowerCase().replace(/\.$/, "") ? url.href : null;
  } catch { return null; }
}

/** Only pre-existing, same-origin workspace mounts; never use a reported URL here. */
export function moduleWorkspaceHref(id: string, nav: NavSection): string {
  switch (id) {
    case "fast": return "/apps/fast/";
    case "devagent": return "/apps/agent/";
    case "wrapper": return "/apps/wrapper/";
    default: return routeHref(nav);
  }
}

/** API-only modules never expose a browser workspace, even with stale status metadata. */
export function isApiOnlyModule(id: string): boolean {
  return id === "base" || id === "security-agent";
}

export function moduleLocalWorkspaceLink(id: string, openUrl: string | null | undefined, homeHostname: string): string | null {
  return isApiOnlyModule(id) ? null : localModuleLink(openUrl, homeHostname);
}
