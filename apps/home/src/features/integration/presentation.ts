import type { ModuleHealthStatus, ModuleOperationalState, ReadinessReportStatus, RuntimeCapabilityStatus } from "@devmoter/contracts";
import type { StatusTone } from "@devmoter/ui";
import type { DependencyRow } from "./model.ts";

export function operationalStateTone(state: ModuleOperationalState | null | undefined): StatusTone {
  if (state === "online") return "success";
  if (state === "degraded" || state === "unavailable") return "warning";
  if (state === "offline") return "neutral";
  return "muted";
}

export function runtimeCapabilityTone(status: RuntimeCapabilityStatus | null | undefined): StatusTone {
  if (status === "available") return "success";
  if (status === "degraded" || status === "unavailable") return "warning";
  return "muted";
}

export function declaredCapabilityTone(status: "available" | "planned" | "not-integrated" | null | undefined): StatusTone {
  if (status === "available") return "success";
  return "muted";
}

export function healthTone(status: ModuleHealthStatus | null | undefined): StatusTone {
  if (status === "pass") return "success";
  if (status === "warn") return "warning";
  if (status === "fail") return "danger";
  return "muted";
}

export function readinessTone(status: ReadinessReportStatus | null | undefined): StatusTone {
  if (status === "ready") return "success";
  if (status === "not-ready") return "danger";
  return "muted";
}

export type SimplifiedReadinessKind = "normal" | "unconfigured" | "failed" | "optional";

export function simplifyReadinessStatus(status: ReadinessReportStatus | null | undefined): SimplifiedReadinessKind {
  if (status === "ready") return "normal";
  if (status === "not-ready") return "failed";
  return "unconfigured";
}

export function simplifyReadinessCheck(status: "pass" | "fail" | "skipped", required: boolean): SimplifiedReadinessKind {
  if (status === "pass") return "normal";
  if (!required && status === "skipped") return "optional";
  if (status === "fail") return "failed";
  return "unconfigured";
}

export function dependencyTone(row: DependencyRow): StatusTone {
  if (row.availability === "satisfied") return "success";
  if (row.availability === "unknown") return "muted";
  return row.optional ? "warning" : "danger";
}
