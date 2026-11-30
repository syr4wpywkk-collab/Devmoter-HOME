import { HOME_API_PREFIX, MODULE_STATES, type HomeOverview, type HomeSandbox } from "@devmoter/contracts";

export class HomeApiError extends Error {
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

/** Minimal shape check so a wrong or hostile responder cannot crash the UI. */
export function isHomeOverview(value: unknown): value is HomeOverview {
  if (!value || typeof value !== "object") return false;
  const v = value as Partial<HomeOverview>;
  return (
    typeof v.home?.version === "string" &&
    typeof v.home.bind?.loopbackOnly === "boolean" &&
    !!v.system?.cpu && !!v.system.memory && !!v.system.storage &&
    Array.isArray(v.modules) &&
    v.modules.every((m) => typeof m?.id === "string" && (MODULE_STATES as readonly string[]).includes(m.state)) &&
    typeof v.security?.assessment === "string" &&
    Array.isArray(v.events)
  );
}

export async function fetchOverview(signal?: AbortSignal, background = false): Promise<HomeOverview> {
  const response = await fetch(`${HOME_API_PREFIX}/overview`, {
    signal,
    credentials: "same-origin",
    cache: "no-store",
    headers: background ? { accept: "application/json", "x-devmoter-background": "1" } : { accept: "application/json" }
  });
  if (!response.ok) throw new HomeApiError(`HTTP ${response.status}`, response.status);
  const body: unknown = await response.json();
  if (!isHomeOverview(body)) throw new HomeApiError("unexpected response");
  return body;
}

/** The agent's sandbox state; anything unexpected reads as unreachable, never as verified. */
export async function fetchSandboxStatus(signal?: AbortSignal, background = false): Promise<HomeSandbox> {
  const response = await fetch(`${HOME_API_PREFIX}/security/sandbox`, {
    signal,
    credentials: "same-origin",
    cache: "no-store",
    headers: background ? { accept: "application/json", "x-devmoter-background": "1" } : { accept: "application/json" }
  });
  if (!response.ok) throw new HomeApiError(`HTTP ${response.status}`, response.status);
  const body = (await response.json()) as Partial<HomeSandbox> | null;
  const agent = body?.agent;
  if (agent === "not-connected" || agent === "unreachable" || agent === "unreadable") return { agent };
  if (agent === "connected" && body && "sandbox" in body) {
    const s = body.sandbox;
    if (s && Array.isArray(s.backends) && Array.isArray(s.runs) && Array.isArray(s.isolated) && (s.verification === null || Array.isArray(s.verification?.checks))) return { agent, sandbox: s };
  }
  return { agent: "unreachable" };
}
