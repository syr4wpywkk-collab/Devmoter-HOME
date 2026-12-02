import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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

/** A recorded entry: the original fields plus tamper-evidence metadata. */
export interface RecentAuditEntry extends AuditEntry {
  at: number;
  /** SHA-256 of the previous chained entry (64 zeroes for a fresh chain). */
  prev?: string;
  /** SHA-256 of the canonical form of this entry (without hash/sig). */
  hash?: string;
  /** Base64 Ed25519 signature over the canonical form of this entry. */
  sig?: string;
  /** False when the entry could not be persisted (audit unavailable at the time). */
  persisted: boolean;
}

export interface VerifyResult {
  ok: boolean;
  /** Number of chained entries checked. */
  checked: number;
  error?: string;
}

const ZERO_HASH = '0'.repeat(64);
const KEY_FILE = 'audit-signing-key.pem';
const PUB_FILE = 'audit-signing-key.pub';

/**
 * Canonical JSON (RFC 8785 / JSON Canonicalization Scheme) for the value
 * subset audit entries use: objects, arrays, strings, finite numbers,
 * booleans and null. Keys are sorted; `undefined` values must already be
 * omitted by the caller. Numbers here are integer millisecond timestamps,
 * for which JSON.stringify matches the JCS number serialization.
 */
export function canonicalize(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('cannot canonicalize a non-finite number');
    return JSON.stringify(value);
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(obj[k])}`).join(',')}}`;
  }
  throw new Error(`cannot canonicalize value of type ${typeof value}`);
}

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * Append-only JSONL audit trail with tamper evidence. Records decisions, never
 * message content.
 *
 * Every persisted entry carries a SHA-256 hash chain (`prev` links to the
 * previous entry's hash) and an Ed25519 signature over the RFC 8785 canonical
 * form of the entry. The signing keypair lives in the data dir
 * (`audit-signing-key.pem`, mode 0600) and is generated on first use; with no
 * data dir an ephemeral in-memory keypair is used. A pre-existing legacy
 * `audit.jsonl` (unsigned lines) is anchored by hashing its raw bytes as the
 * genesis `prev`, so edits to old history break verification too.
 *
 * Writes are synchronous appends: ordering is guaranteed and a failed write
 * is detected immediately instead of being swallowed. Once a write (or the
 * key, or the existing log) fails, the log is sticky-unavailable until
 * restart; privileged operations must check `isAvailable()` and refuse to run
 * unaudited (fail closed). Entries recorded while unavailable are kept in
 * memory only, marked `persisted: false`.
 */
export class AuditLog {
  private readonly file: string | null;
  private readonly dir: string | null;
  private signKey: KeyObject | null = null;
  private publicKeyPem: string | null = null;
  private head: string = ZERO_HASH;
  private available = true;
  private error: Error | null = null;
  readonly recent: RecentAuditEntry[] = [];

  constructor(dataDir: string | null) {
    this.dir = dataDir;
    this.file = dataDir ? join(dataDir, 'audit.jsonl') : null;
    try {
      if (dataDir) mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      this.loadOrCreateKey();
      this.loadChainHead();
    } catch (err) {
      this.markUnavailable(err);
    }
  }

  /** True while the trail can be written and verified; false after any failure. */
  isAvailable(): boolean {
    return this.available;
  }

  /** The error that made the trail unavailable, if any. */
  get lastError(): Error | null {
    return this.error;
  }

  /** PEM of the public verification key, or null when the log is unavailable. */
  getPublicKeyPem(): string | null {
    return this.publicKeyPem;
  }

  /**
   * Writes are synchronous, so there is nothing to flush; kept so callers
   * can await persistence uniformly.
   */
  async flush(): Promise<void> {}

  record(entry: AuditEntry): void {
    const at = Date.now();
    const clean: AuditEntry = { kind: entry.kind };
    if (entry.runId !== undefined) clean.runId = entry.runId;
    if (entry.sessionId !== undefined) clean.sessionId = entry.sessionId;
    if (entry.mode !== undefined) clean.mode = entry.mode;
    if (entry.tool !== undefined) clean.tool = entry.tool;
    if (entry.decision !== undefined) clean.decision = entry.decision;
    if (entry.reason !== undefined) clean.reason = cleanReason(entry.reason);

    if (!this.available || !this.signKey) {
      this.pushRecent({ ...clean, at, persisted: false });
      return;
    }
    const payload = { at, ...clean, prev: this.head };
    let stored: RecentAuditEntry;
    try {
      const canonical = canonicalize(payload);
      const hash = sha256Hex(canonical);
      const sig = cryptoSign(null, Buffer.from(canonical, 'utf8'), this.signKey).toString('base64');
      // `persisted` is bookkeeping only: it is NOT part of the signed line.
      stored = { ...payload, hash, sig, persisted: true };
    } catch (err) {
      this.markUnavailable(err);
      this.pushRecent({ ...clean, at, persisted: false });
      return;
    }
    try {
      if (this.file) appendFileSync(this.file, JSON.stringify(storedLine(stored)) + '\n', { mode: 0o600 });
    } catch (err) {
      this.markUnavailable(err);
      this.pushRecent({ ...clean, at, persisted: false });
      return;
    }
    this.head = stored.hash!;
    this.pushRecent(stored);
  }

  /**
   * Re-reads the audit file and verifies the whole chain: the legacy anchor,
   * every `prev` link, every entry hash, and every Ed25519 signature.
   * Returns the first problem found. A missing file verifies clean (0 entries).
   */
  verifyFile(): VerifyResult {
    if (!this.available || !this.publicKeyPem) {
      return { ok: false, checked: 0, error: this.error ? `audit unavailable: ${this.error.message}` : 'audit unavailable' };
    }
    if (!this.file) return this.verifyLines(this.recent.filter((e) => e.persisted).map((e) => JSON.stringify(storedLine(e))));
    let content: string;
    try {
      content = readFileSync(this.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { ok: true, checked: 0 };
      return { ok: false, checked: 0, error: `cannot read audit log: ${(err as Error).message}` };
    }
    return this.verifyLines(content.split('\n').filter((l) => l.length > 0), content);
  }

  /**
   * Verifies parsed lines. `rawContent` (when given) is the exact file bytes,
   * used to anchor the chain to any pre-existing legacy (unsigned) prefix.
   */
  private verifyLines(lines: string[], rawContent?: string): VerifyResult {
    let expectedPrev: string | null = null;
    let checked = 0;
    for (let i = 0; i < lines.length; i++) {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(lines[i]) as Record<string, unknown>;
      } catch {
        return { ok: false, checked, error: `line ${i + 1}: not valid JSON` };
      }
      const { hash, sig, ...rest } = parsed;
      if (typeof hash !== 'string' || typeof sig !== 'string') {
        // Legacy (pre-chain) line: it belongs to the anchored prefix.
        if (checked > 0) return { ok: false, checked, error: `line ${i + 1}: unsigned entry after chained entries` };
        continue;
      }
      if (expectedPrev === null) {
        // Genesis: the first chained entry's prev must commit to the exact
        // raw bytes of everything before it (legacy unsigned history, if any).
        let anchor = ZERO_HASH;
        if (i > 0) {
          if (rawContent !== undefined) {
            let offset = 0;
            for (let j = 0; j < i; j++) offset += lines[j].length + 1;
            anchor = sha256Hex(rawContent.slice(0, offset));
          } else {
            anchor = sha256Hex(lines.slice(0, i).join('\n') + '\n');
          }
        }
        if (rest.prev !== anchor) {
          return { ok: false, checked, error: `line ${i + 1}: genesis prev does not match the pre-existing log content` };
        }
      } else if (rest.prev !== expectedPrev) {
        return { ok: false, checked, error: `line ${i + 1}: prev does not match the previous entry hash (reordered or deleted entry?)` };
      }
      let canonical: string;
      try {
        canonical = canonicalize(rest);
      } catch (err) {
        return { ok: false, checked, error: `line ${i + 1}: ${(err as Error).message}` };
      }
      if (sha256Hex(canonical) !== hash) {
        return { ok: false, checked, error: `line ${i + 1}: hash mismatch (entry was edited)` };
      }
      let sigOk = false;
      try {
        sigOk = cryptoVerify(null, Buffer.from(canonical, 'utf8'), this.publicKeyPem!, Buffer.from(sig, 'base64'));
      } catch {
        sigOk = false;
      }
      if (!sigOk) {
        return { ok: false, checked, error: `line ${i + 1}: signature mismatch (entry was forged or edited)` };
      }
      expectedPrev = hash;
      checked++;
    }
    return { ok: true, checked };
  }

  private loadOrCreateKey(): void {
    if (!this.dir) {
      const { privateKey, publicKey } = generateKeyPairSync('ed25519');
      this.signKey = privateKey;
      this.publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
      return;
    }
    const keyPath = join(this.dir, KEY_FILE);
    const pubPath = join(this.dir, PUB_FILE);
    if (existsSync(keyPath)) {
      const pem = readFileSync(keyPath, 'utf8');
      this.signKey = createPrivateKey(pem);
      this.publicKeyPem = createPublicKey(this.signKey).export({ type: 'spki', format: 'pem' }).toString();
      if (!existsSync(pubPath)) writeFileSync(pubPath, this.publicKeyPem, { mode: 0o644 });
      return;
    }
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    this.publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    writeFileSync(keyPath, privatePem, { mode: 0o600 });
    writeFileSync(pubPath, this.publicKeyPem, { mode: 0o644 });
    this.signKey = privateKey;
  }

  private loadChainHead(): void {
    if (!this.file || !existsSync(this.file)) {
      this.head = ZERO_HASH;
      return;
    }
    const content = readFileSync(this.file, 'utf8');
    const lines = content.split('\n').filter((l) => l.length > 0);
    let lastChained: Record<string, unknown> | null = null;
    for (let i = 0; i < lines.length; i++) {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(lines[i]) as Record<string, unknown>;
      } catch {
        if (lastChained) throw new Error(`audit log line ${i + 1} is not valid JSON (corrupt tail after chained entries)`);
        continue; // legacy prefix: raw bytes are anchored, content need not parse
      }
      if (typeof parsed.hash === 'string') {
        lastChained = parsed;
      } else if (lastChained) {
        throw new Error(`audit log line ${i + 1} is an unsigned entry after chained entries`);
      }
    }
    if (!lastChained) {
      // No chained entries yet: anchor the chain to the raw legacy content.
      this.head = lines.length > 0 ? sha256Hex(content) : ZERO_HASH;
      return;
    }
    this.head = lastChained.hash as string;
  }

  private pushRecent(entry: RecentAuditEntry): void {
    this.recent.push(entry);
    if (this.recent.length > 500) this.recent.shift();
  }

  private markUnavailable(err: unknown): void {
    if (this.available) {
      this.available = false;
      this.error = err instanceof Error ? err : new Error(String(err));
      console.error(`[audit] audit log unavailable: ${this.error.message}`);
    }
  }
}

function cleanReason(reason: string): string {
  return redact(reason).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 240);
}

/** The exact object persisted per line: the signed fields, no bookkeeping. */
function storedLine(e: RecentAuditEntry): Record<string, unknown> {
  const { persisted: _persisted, ...rest } = e;
  return rest;
}
