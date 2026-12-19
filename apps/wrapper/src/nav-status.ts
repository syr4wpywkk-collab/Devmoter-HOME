export const WRAPPER_NAV_STATUSES = ["available", "host-only", "planned"] as const;
export type WrapperNavStatus = (typeof WRAPPER_NAV_STATUSES)[number];

const HOST_ONLY = new Set(["create", "analyzer"]);
const PLANNED = new Set(["designer", "backend", "databases", "builds", "deployments"]);

/**
 * Wrapper navigation status (#474): host-only operations, planned features
 * and available screens are distinguishable without changing their routes.
 */
export function wrapperNavStatus(id: string, homeMounted: boolean): WrapperNavStatus {
  if (HOST_ONLY.has(id)) return homeMounted ? "host-only" : "available";
  if (PLANNED.has(id)) return "planned";
  return "available";
}

export const WRAPPER_NAV_STATUS_LABEL: Record<WrapperNavStatus, string> = {
  available: "利用可能",
  "host-only": "ホスト限定",
  planned: "計画中",
};
