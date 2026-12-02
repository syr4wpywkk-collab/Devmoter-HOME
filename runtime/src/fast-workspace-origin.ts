import { isIP } from "node:net";

const DNS = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*$/i;

export function httpsWorkspaceOrigin(raw: string): URL {
  // Reject whitespace, escaping and anything that is not a literal HTTPS authority.
  if (!/^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?\/?$/i.test(raw)) throw new Error("Expected an HTTPS root URL with a DNS hostname");
  const url = new URL(raw);
  if (!DNS.test(url.hostname) || isIP(url.hostname) || url.port === "0") throw new Error("Expected a valid HTTPS DNS hostname and port");
  return url;
}

export function selectFastWorkspaceOrigin(input: {
  fullUrl: string; basicEnabled: string; basicOrigin: string; homeHosts: string; homeAuth: string; securityEnabled: boolean; owner: string;
}): string {
  if (input.basicEnabled !== "0" && input.basicEnabled !== "1") throw new Error("DEVMOTER_HOME_FAST_UI_EXPERIMENTAL must be 0 or 1");
  if (!input.fullUrl && input.basicEnabled === "0") return "";
  if (input.homeAuth !== "required" || !input.securityEnabled) throw new Error("FAST workspace requires HOME authentication and Security Agent");
  if (input.fullUrl) {
    if (input.basicEnabled === "1") throw new Error("Disable FAST Basic before enabling a distinct native FAST origin");
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(input.owner)) throw new Error("Set the existing FAST Security Agent account explicitly");
    const full = httpsWorkspaceOrigin(input.fullUrl);
    const homeHosts = input.homeHosts.split(",").map(s => s.trim().toLowerCase().replace(/\.$/, "")).filter(Boolean);
    if (!homeHosts.length) throw new Error("Set the HOME allowed hostname before enabling a distinct FAST origin");
    if (homeHosts.includes(full.hostname)) throw new Error("FAST native workspace must use a different hostname from HOME; a different port is insufficient");
    if (input.basicOrigin && httpsWorkspaceOrigin(input.basicOrigin).hostname === full.hostname) throw new Error("FAST native hostname must differ from the HOME mounted origin");
    return full.origin;
  }
  const basic = httpsWorkspaceOrigin(input.basicOrigin);
  const homeHosts = input.homeHosts.split(",").map(s => s.trim().toLowerCase().replace(/\.$/, "")).filter(Boolean);
  if (!homeHosts.includes(basic.hostname)) throw new Error("FAST Basic origin must use an explicitly allowed HOME hostname");
  return basic.origin;
}
