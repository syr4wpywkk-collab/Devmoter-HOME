import type { ApplicationManifest } from "../../../../packages/wrapper-contracts/src/index.ts";

export type FileMap = Record<string, string>;

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[c] as string);
}

export function frameAllowed(manifest: ApplicationManifest, analysisFrameAllowed: boolean | null): boolean {
  return Boolean(manifest.target.url) && analysisFrameAllowed !== false;
}

/** CSP for the generated shell. Only the target's allowed origins may be framed. */
export function shellCsp(manifest: ApplicationManifest, framed: boolean): string {
  const frames = framed ? manifest.network.allowedOrigins.join(" ") : "'none'";
  return [
    "default-src 'self'", "script-src 'self'", "style-src 'self'", "img-src 'self' data:", "connect-src 'self'",
    `frame-src ${frames}`, "object-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'"
  ].join("; ");
}

/** Runtime config read by the shell script. Contains no secrets: only references reach the gateway. */
export function runtimeConfig(manifest: ApplicationManifest, framed: boolean) {
  return {
    id: manifest.id,
    name: manifest.name,
    mode: manifest.mode,
    targetUrl: manifest.target.url,
    framed,
    allowedOrigins: manifest.network.allowedOrigins,
    externalLinks: manifest.ui.externalLinks,
    shortcuts: manifest.ui.shortcuts,
    bookmarks: manifest.mode === "enhanced-wrapper",
    operations: manifest.target.operations,
    splash: manifest.ui.splash
  };
}

export function iconSvg(manifest: ApplicationManifest): string {
  const letter = escapeHtml((manifest.name.trim()[0] ?? "A").toUpperCase());
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="96" fill="${manifest.ui.themeColor}"/><text x="256" y="330" font-family="system-ui, sans-serif" font-size="240" font-weight="600" text-anchor="middle" fill="#edf4ef">${letter}</text></svg>\n`;
}
