/**
 * Navigation & shell integration helpers for #328 (FAST common shell & routing).
 * Scoped to connecting HOME (#292) with FAST surfaces under /apps/fast/
 * while preserving direct FAST standalone usage.
 */

export const FAST_HOME_MOUNT = "/apps/fast/";
export const ALLOWED_FAST_SURFACES = ["codex", "settings", "setup"] as const;
export type AllowedFastSurface = (typeof ALLOWED_FAST_SURFACES)[number];

/**
 * Normalizes a requested FAST surface name to an allowed surface,
 * falling back to "codex" for unknown or hidden targets.
 */
export function normalizeFastSurface(raw: string | null | undefined): AllowedFastSurface {
  if (!raw || typeof raw !== "string") return "codex";
  const trimmed = raw.trim().toLowerCase();
  if ((ALLOWED_FAST_SURFACES as readonly string[]).includes(trimmed)) {
    return trimmed as AllowedFastSurface;
  }
  return "codex";
}

/**
 * Builds a same-origin URL for a FAST surface, supporting both HOME-mounted
 * (/apps/fast/) and direct standalone FAST (/) modes.
 */
export function buildFastSurfaceUrl(
  surface: string | null | undefined,
  options: { mountedInHome: boolean; projectId?: string | null } = { mountedInHome: true },
): string {
  const normalized = normalizeFastSurface(surface);
  const basePath = options.mountedInHome ? FAST_HOME_MOUNT : "/";
  const params = new URLSearchParams();
  params.set("surface", normalized);
  if (options.projectId && options.projectId.trim()) {
    params.set("project", options.projectId.trim());
  }
  return `${basePath}?${params.toString()}`;
}

/**
 * Guards navigation when there are unsaved changes.
 */
export function canLeaveFastSurface(hasUnsavedChanges: boolean, confirmDiscard: () => boolean): boolean {
  if (!hasUnsavedChanges) return true;
  return confirmDiscard();
}
