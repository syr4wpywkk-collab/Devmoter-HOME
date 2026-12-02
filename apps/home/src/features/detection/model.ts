import { DETECTION_MAX_DAYS, type DetectionDisposition, type DetectionFinding, type FindingSeverity, type SecurityScanSummary } from "@devmoter/contracts";

export type DetectionView = "open" | "handled" | "all";
export const DAY_CHOICES = [7, 30, 90, 365] as const;
export const DETECTION_PAGE_SIZE = 20;

export function visibleFindings(
  findings: readonly DetectionFinding[],
  view: DetectionView,
  severity: FindingSeverity | "all",
  query = ""
): DetectionFinding[] {
  const q = query.trim().toLowerCase();
  return findings.filter((f) => {
    if (!(view === "all" || (view === "open") === (f.disposition === null))) return false;
    if (!(severity === "all" || f.severity === severity)) return false;
    if (!q) return true;
    return (
      f.ruleId.toLowerCase().includes(q) ||
      f.target.toLowerCase().includes(q) ||
      f.message.toLowerCase().includes(q) ||
      f.fingerprint.toLowerCase().includes(q)
    );
  });
}

export interface SeverityGroups {
  highPriority: DetectionFinding[];
  lowPriority: DetectionFinding[];
}

/** Critical and high findings are expanded by default; medium and low are collapsed. */
export function groupFindingsByPriority(findings: readonly DetectionFinding[]): SeverityGroups {
  const highPriority: DetectionFinding[] = [];
  const lowPriority: DetectionFinding[] = [];
  for (const f of findings) {
    if (f.severity === "critical" || f.severity === "high") highPriority.push(f);
    else lowPriority.push(f);
  }
  return { highPriority, lowPriority };
}

export interface PaginatedFindings {
  items: DetectionFinding[];
  page: number;
  totalPages: number;
  total: number;
}

export function paginateFindings(findings: readonly DetectionFinding[], page: number, pageSize = DETECTION_PAGE_SIZE): PaginatedFindings {
  const total = findings.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(Math.max(1, page), totalPages);
  const start = (safePage - 1) * pageSize;
  return {
    items: findings.slice(start, start + pageSize),
    page: safePage,
    totalPages,
    total,
  };
}

export const dayChoices = (state: DetectionDisposition) => DAY_CHOICES.filter((d) => d <= DETECTION_MAX_DAYS[state]);

/** Scanners whose result is not a clean bill: not run, failed, stale, or cut short. */
export const coverageGaps = (coverage: readonly SecurityScanSummary[]) => coverage.filter((c) => c.coverage !== "scanned" || c.truncated);
