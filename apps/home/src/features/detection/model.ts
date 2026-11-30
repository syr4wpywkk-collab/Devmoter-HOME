import { DETECTION_MAX_DAYS, type DetectionDisposition, type DetectionFinding, type FindingSeverity, type SecurityScanSummary } from "@devmoter/contracts";

export type DetectionView = "open" | "handled" | "all";
export const DAY_CHOICES = [7, 30, 90, 365] as const;

export function visibleFindings(findings: readonly DetectionFinding[], view: DetectionView, severity: FindingSeverity | "all"): DetectionFinding[] {
  return findings.filter((f) => (view === "all" || (view === "open") === (f.disposition === null)) && (severity === "all" || f.severity === severity));
}

export const dayChoices = (state: DetectionDisposition) => DAY_CHOICES.filter((d) => d <= DETECTION_MAX_DAYS[state]);

/** Scanners whose result is not a clean bill: not run, failed, stale, or cut short. */
export const coverageGaps = (coverage: readonly SecurityScanSummary[]) => coverage.filter((c) => c.coverage !== "scanned" || c.truncated);
