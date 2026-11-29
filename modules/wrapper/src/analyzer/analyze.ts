// Web Service Analyzer. Everything read from the target is untrusted data:
// it is cleaned, truncated and shown to the user, never fed to a model as an
// instruction. JavaScript is not executed, so this is a static first pass.

import { safeFetch, NetworkPolicyError, type NetworkPolicy } from "../net/policy.ts";

export interface AnalysisReport {
  requestedUrl: string;
  finalUrl: string | null;
  origin: string | null;
  reachable: boolean;
  status: number | null;
  error: string | null;
  title: string | null;
  description: string | null;
  themeColor: string | null;
  responsive: boolean;
  pwa: { manifestUrl: string | null; name: string | null; display: string | null; iconCount: number; serviceWorkerHint: boolean };
  icons: string[];
  navigationLinks: { text: string; href: string }[];
  frameEmbedding: { allowed: boolean | null; reason: string };
  externalHosts: string[];
  authHints: string[];
  apiHints: string[];
  browserFeatures: string[];
  termsLinks: string[];
  limitations: string[];
  contentIsUntrusted: true;
}

const MAX_TEXT = 200;

export function cleanText(value: string | null | undefined, max = MAX_TEXT): string | null {
  if (!value) return null;
  const text = decodeEntities(value).replace(/<[^>]*>/g, " ").replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e]/g, " ").replace(/\s+/g, " ").trim();
  return text ? text.slice(0, max) : null;
}

function decodeEntities(value: string): string {
  return value
    .replace(/&#(\d+);/g, (_, n: string) => safeCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => safeCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, "\"").replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");
}

function safeCodePoint(n: number): string {
  return Number.isInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : " ";
}

function attr(tag: string, name: string): string | null {
  const match = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"));
  return match ? decodeEntities(match[1] ?? match[2] ?? match[3] ?? "") : null;
}

function tags(html: string, name: string): string[] {
  return html.match(new RegExp(`<${name}\\b[^>]*>`, "gi")) ?? [];
}

function absolute(href: string | null, base: string): string | null {
  if (!href) return null;
  try {
    const url = new URL(href, base);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}

/** frame-ancestors / X-Frame-Options decide whether a PWA shell may embed the page. */
export function frameEmbedding(headers: Record<string, string | string[] | undefined>): AnalysisReport["frameEmbedding"] {
  const csp = [headers["content-security-policy"]].flat().filter(Boolean).join(";");
  const ancestors = csp.split(";").map((d) => d.trim()).find((d) => d.toLowerCase().startsWith("frame-ancestors"));
  if (ancestors) {
    const sources = ancestors.split(/\s+/).slice(1);
    if (sources.includes("*")) return { allowed: true, reason: "CSP frame-ancestors allows any origin" };
    return { allowed: false, reason: `CSP ${ancestors.slice(0, 120)}` };
  }
  const xfo = [headers["x-frame-options"]].flat().filter(Boolean).join(",").toLowerCase();
  if (xfo.includes("deny") || xfo.includes("sameorigin")) return { allowed: false, reason: `X-Frame-Options: ${xfo.slice(0, 40)}` };
  return { allowed: true, reason: "no frame restriction header" };
}

export async function analyzeService(url: string, policy: NetworkPolicy, fetcher = safeFetch): Promise<AnalysisReport> {
  const report: AnalysisReport = {
    requestedUrl: url, finalUrl: null, origin: null, reachable: false, status: null, error: null,
    title: null, description: null, themeColor: null, responsive: false,
    pwa: { manifestUrl: null, name: null, display: null, iconCount: 0, serviceWorkerHint: false },
    icons: [], navigationLinks: [], frameEmbedding: { allowed: null, reason: "not analyzed" },
    externalHosts: [], authHints: [], apiHints: [], browserFeatures: [], termsLinks: [],
    limitations: [
      "JavaScript is not executed; content rendered only by scripts is not seen.",
      "Pages behind a login are not analyzed, and no credentials are sent.",
      "Terms of use are listed for you to read; Wrapper does not interpret them."
    ],
    contentIsUntrusted: true
  };
  let page;
  try {
    page = await fetcher(url, { ...policy, maxBytes: 2 * 1024 * 1024 });
  } catch (error) {
    report.error = error instanceof NetworkPolicyError ? `refused by network policy: ${error.message}` : `unreachable: ${(error as Error).message}`;
    return report;
  }
  report.finalUrl = page.finalUrl;
  report.origin = new URL(page.finalUrl).origin;
  report.status = page.status;
  report.reachable = page.status >= 200 && page.status < 400;
  report.frameEmbedding = frameEmbedding(page.headers);
  if (page.truncated) report.limitations.push("The page is larger than 2 MB; only the first 2 MB were read.");
  const contentType = String(page.headers["content-type"] ?? "");
  if (contentType.includes("json")) {
    report.apiHints.push("The URL returns JSON; it may be an API endpoint (consider API Native).");
    return report;
  }
  const html = page.body;
  const base = page.finalUrl;
  report.title = cleanText(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]);
  for (const meta of tags(html, "meta")) {
    const name = (attr(meta, "name") ?? attr(meta, "property") ?? "").toLowerCase();
    const content = attr(meta, "content");
    if (name === "description" || name === "og:description") report.description ??= cleanText(content);
    if (name === "theme-color" && content && /^#[0-9a-f]{6}$/i.test(content.trim())) report.themeColor = content.trim().toLowerCase();
    if (name === "viewport" && content?.includes("width=device-width")) report.responsive = true;
  }
  const hosts = new Set<string>();
  for (const link of tags(html, "link")) {
    const rel = (attr(link, "rel") ?? "").toLowerCase();
    const href = absolute(attr(link, "href"), base);
    if (!href) continue;
    if (rel.includes("manifest")) report.pwa.manifestUrl = href;
    if (rel.includes("icon")) report.icons.push(href);
    if (rel === "api" || /openapi|swagger/i.test(href)) report.apiHints.push(`Linked API description: ${href}`);
    hosts.add(new URL(href).host);
  }
  for (const name of ["script", "img", "iframe", "source"]) {
    for (const tag of tags(html, name)) {
      const href = absolute(attr(tag, "src"), base);
      if (href) hosts.add(new URL(href).host);
    }
  }
  for (const form of tags(html, "form")) {
    const action = absolute(attr(form, "action"), base);
    if (action) hosts.add(new URL(action).host);
  }
  hosts.delete(new URL(base).host);
  report.externalHosts = [...hosts].sort().slice(0, 50);

  const anchors = html.match(/<a\b[^>]*>[\s\S]*?<\/a>/gi) ?? [];
  for (const anchor of anchors) {
    const href = absolute(attr(anchor, "href"), base);
    const text = cleanText(anchor.replace(/^<a\b[^>]*>/i, "").replace(/<\/a>$/i, ""), 60);
    if (!href || !text) continue;
    if (/terms|tos|legal|policy|利用規約|規約|プライバシー/i.test(href + text)) report.termsLinks.push(href);
    else if (new URL(href).origin === report.origin && report.navigationLinks.length < 20 && !report.navigationLinks.some((l) => l.href === href)) report.navigationLinks.push({ text, href });
    if (/developer|api\b|docs\/api|openapi|swagger/i.test(href) && report.apiHints.length < 10) report.apiHints.push(`Developer or API link: ${href}`);
  }
  report.termsLinks = [...new Set(report.termsLinks)].slice(0, 10);
  if (/<input\b[^>]*type\s*=\s*["']?password/i.test(html)) report.authHints.push("Password form on the page");
  if (/oauth|openid|accounts\.google\.com|login\.microsoftonline\.com|appleid\.apple\.com/i.test(html)) report.authHints.push("OAuth / OpenID sign-in link");
  if (/navigator\.credentials|webauthn|passkey/i.test(html)) report.authHints.push("WebAuthn / passkey");
  report.pwa.serviceWorkerHint = /serviceWorker\s*\.\s*register/.test(html);
  const features: [RegExp, string][] = [
    [/getUserMedia/, "camera / microphone"], [/Notification\s*\.\s*requestPermission|PushManager/, "notifications"],
    [/geolocation/, "geolocation"], [/navigator\.clipboard/, "clipboard"], [/showOpenFilePicker|type\s*=\s*["']?file/i, "file picker"],
    [/indexedDB|localStorage/, "local storage"], [/WebSocket\s*\(/, "WebSocket"]
  ];
  for (const [pattern, label] of features) if (pattern.test(html)) report.browserFeatures.push(label);

  if (report.pwa.manifestUrl && new URL(report.pwa.manifestUrl).origin === report.origin) {
    try {
      const manifest = await fetcher(report.pwa.manifestUrl, { ...policy, maxBytes: 256 * 1024, accept: "application/manifest+json,application/json" });
      const data = JSON.parse(manifest.body) as { name?: unknown; short_name?: unknown; display?: unknown; icons?: unknown };
      report.pwa.name = cleanText(typeof data.name === "string" ? data.name : typeof data.short_name === "string" ? data.short_name : null, 80);
      report.pwa.display = typeof data.display === "string" ? cleanText(data.display, 20) : null;
      report.pwa.iconCount = Array.isArray(data.icons) ? data.icons.length : 0;
    } catch {
      report.limitations.push("The web app manifest could not be read.");
    }
  }
  return report;
}
