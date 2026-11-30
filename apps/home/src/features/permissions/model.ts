import type { HomePermissionChange, HomePermissionFinding, HomePermissionGrant } from "@devmoter/contracts";

export const PRINCIPAL_KINDS = ["agent", "subagent", "ai_model", "application", "module", "mcp_server", "service", "user", "device"] as const;
export const RESOURCE_KINDS = [
  "project", "file", "database", "network", "secret", "module", "application", "agent", "subagent", "ai_model", "mcp_server",
  "system_operation", "permission", "audit_log", "incident", "policy", "backup", "user", "device"
] as const;
export const ACTIONS = ["read", "create", "update", "delete", "execute", "connect", "use", "delegate", "grant", "revoke", "admin"] as const;
export const DURATIONS = [
  { key: "1h", ms: 3_600_000 },
  { key: "1d", ms: 86_400_000 },
  { key: "7d", ms: 604_800_000 },
  { key: "30d", ms: 2_592_000_000 },
  { key: "none", ms: undefined }
] as const;

const SEVERITY: Record<string, number> = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };

export interface SubjectGroup {
  subject: string;
  grants: HomePermissionGrant[];
  findings: HomePermissionFinding[];
  /** Holds a grant issued by the system at bootstrap: the local owner. */
  owner: boolean;
}

/** `kind:id` → `{kind,id}`; the id may itself contain `:`. */
export function splitPrincipal(p: string): { kind: string; id: string } {
  const i = p.indexOf(":");
  return i < 0 ? { kind: "", id: p } : { kind: p.slice(0, i), id: p.slice(i + 1) };
}

/** Active grants per subject, the riskiest first and the owner last; revoked/expired go to history only. */
export function groupBySubject(grants: HomePermissionGrant[], findings: HomePermissionFinding[]): SubjectGroup[] {
  const groups = new Map<string, SubjectGroup>();
  for (const g of grants) {
    if (g.state !== "active") continue;
    const group = groups.get(g.subject) ?? { subject: g.subject, grants: [], findings: [], owner: false };
    group.grants.push(g);
    if (g.grantedBy === "service:security-agent/core") group.owner = true;
    groups.set(g.subject, group);
  }
  for (const f of findings) groups.get(f.subject)?.findings.push(f);
  const risk = (g: SubjectGroup) => Math.max(-1, ...g.findings.map((f) => SEVERITY[f.severity] ?? 0));
  return [...groups.values()].sort((a, b) => Number(a.owner) - Number(b.owner) || risk(b) - risk(a) || a.subject.localeCompare(b.subject));
}

/** Delegation depth of a grant (0 = issued directly). */
export function depthOf(g: HomePermissionGrant, byId: Map<string, HomePermissionGrant>): number {
  let d = 0;
  for (let p = g.parent; p && d < 16; p = byId.get(p)?.parent ?? "") d++;
  return d;
}

export interface ChangeRow { at: string; actor: string; kind: string; subject: string; count: number }

/** Folds consecutive changes of the same kind, actor, subject and time (owner bootstrap writes one per grant). */
export function collapseHistory(history: HomePermissionChange[], subjectOf: (grantId: string) => string): ChangeRow[] {
  const rows: ChangeRow[] = [];
  for (const h of history) {
    const subject = h.subject || subjectOf(h.grantId);
    const last = rows.at(-1);
    if (last && last.kind === h.kind && last.actor === h.actor && last.subject === subject && last.at === h.at) last.count += 1;
    else rows.push({ at: h.at, actor: h.actor, kind: h.kind, subject, count: 1 });
  }
  return rows;
}
