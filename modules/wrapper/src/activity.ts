import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { looksLikeSecretValue } from "../../../packages/wrapper-contracts/src/index.ts";

export interface ActivityEntry {
  at: string;
  kind: string;
  appId: string | null;
  detail: string;
  outcome: "ok" | "refused" | "failed";
}

/** Append-only activity log (JSONL). Records what happened, never secret values or page content. */
export class ActivityLog {
  readonly file: string;
  constructor(dataDir: string) {
    this.file = join(dataDir, "activity.jsonl");
  }

  record(kind: string, appId: string | null, detail: string, outcome: ActivityEntry["outcome"] = "ok"): ActivityEntry {
    const safe = looksLikeSecretValue(detail) ? "[redacted]" : detail.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 300);
    const entry: ActivityEntry = { at: new Date().toISOString(), kind, appId, detail: safe, outcome };
    appendFileSync(this.file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    return entry;
  }

  list(limit = 200, appId?: string): ActivityEntry[] {
    if (!existsSync(this.file)) return [];
    const lines = readFileSync(this.file, "utf8").trim().split("\n").filter(Boolean);
    const entries: ActivityEntry[] = [];
    for (let i = lines.length - 1; i >= 0 && entries.length < limit; i--) {
      try {
        const entry = JSON.parse(lines[i] as string) as ActivityEntry;
        if (!appId || entry.appId === appId) entries.push(entry);
      } catch {
        // A torn last line after a crash is skipped.
      }
    }
    return entries;
  }
}
