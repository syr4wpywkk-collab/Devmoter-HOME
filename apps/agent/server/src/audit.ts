import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface AuditEntry {
  kind: string;
  runId?: string;
  sessionId?: string | null;
  mode?: string;
  tool?: string;
  decision?: 'allow' | 'deny';
  reason?: string;
}

/** Append-only JSONL audit trail. Records decisions, never message content. */
export class AuditLog {
  private readonly file: string | null;
  readonly recent: (AuditEntry & { at: number })[] = [];

  constructor(dataDir: string | null) {
    this.file = dataDir ? join(dataDir, 'audit.jsonl') : null;
  }

  record(entry: AuditEntry): void {
    const line = { at: Date.now(), ...entry };
    this.recent.push(line);
    if (this.recent.length > 500) this.recent.shift();
    if (this.file) void appendFile(this.file, JSON.stringify(line) + '\n', { mode: 0o600 }).catch(() => {});
  }
}
