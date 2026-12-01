import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { redact } from './redact.ts';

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
    const line = { at: Date.now(), ...entry, reason: entry.reason === undefined ? undefined : cleanReason(entry.reason) };
    this.recent.push(line);
    if (this.recent.length > 500) this.recent.shift();
    if (this.file) void appendFile(this.file, JSON.stringify(line) + '\n', { mode: 0o600 }).catch(() => {});
  }
}

function cleanReason(reason: string): string {
  return redact(reason).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 240);
}
