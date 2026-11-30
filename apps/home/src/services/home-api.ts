import { HOME_API_PREFIX, MODULE_STATES, type HomeOverview } from "@devmoter/contracts";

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
