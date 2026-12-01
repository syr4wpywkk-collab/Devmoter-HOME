// Durable storage for DevMoter shared product data.
//
// The store is deliberately not another SQL API: callers use the validated data
// service in service.ts, while this file owns the schema, migrations, revision
// history, append-only session events and backup/restore consistency. Writes are
// serialized across processes with the same file-lock protocol as the key and
// audit stores, and each multi-step write is one IMMEDIATE SQLite transaction.

import { createHash, randomUUID } from 'node:crypto';
import { constants, statSync } from 'node:fs';
import { chmod, copyFile, mkdir, open, lstat, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { withFileLock } from '../file-lock.ts';

export const DATA_SCHEMA_VERSION = 1;
export const DATA_COLLECTIONS = ['projects', 'sessions', 'memories', 'settings', 'knowledge', 'artifacts'] as const;
export type DataCollection = (typeof DATA_COLLECTIONS)[number];

export interface StoredRecord {
  collection: DataCollection;
  id: string;
  /** Natural unique key for collections that have one (projects and settings); null otherwise. */
  key: string | null;
  revision: number;
  createdAt: string;
  updatedAt: string;
  body: unknown;
}

export interface ProjectAlias {
  module: string;
  externalId: string;
  projectId: string;
  createdAt: string;
}

export interface SessionEventInput {
  id: string;
  type: string;
  actor: string | null;
  at: string;
  payload: unknown;
}

export interface StoredSessionEvent extends SessionEventInput {
  sessionId: string;
  seq: number;
  cursor: string;
  contentHash: string;
}

export interface BackupManifest {
  format: 'devmoter-base-data-backup';
  version: 1;
  id: string;
  createdAt: string;
  schemaVersion: number;
  databaseFile: 'data.sqlite';
  bytes: number;
  sha256: string;
}

export class DataStoreError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'DataStoreError';
    this.status = status;
    this.code = code;
  }
}

const STORE_COLLECTIONS = new Set<string>(DATA_COLLECTIONS);
const sha256 = (value: string | Buffer | Uint8Array): string => createHash('sha256').update(value).digest('hex');

function fileIdentitySync(file: string): string {
  const info = statSync(file, { bigint: true });
  return `${info.dev.toString()}:${info.ino.toString()}`;
}

function isCollection(value: string): value is DataCollection {
  return STORE_COLLECTIONS.has(value);
}

function connect(file: string): DatabaseSync {
  const db = new DatabaseSync(file, { enableForeignKeyConstraints: true });
  // DELETE journaling keeps the database one file. That makes the locked file copy a
  // complete backup; synchronous=FULL keeps a committed transaction durable.
  db.exec('PRAGMA journal_mode=DELETE');
  db.exec('PRAGMA synchronous=FULL');
  db.exec('PRAGMA foreign_keys=ON');
  db.exec('PRAGMA busy_timeout=5000');
  return db;
}

function migrate(db: DatabaseSync): void {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
  const row = db.prepare('SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations').get() as { version?: unknown } | undefined;
  const current = Number(row?.version ?? 0);
  if (current > DATA_SCHEMA_VERSION) {
    throw new DataStoreError(409, 'schema_too_new', `the data store schema version ${current} is newer than this DevMoter Base understands (${DATA_SCHEMA_VERSION})`);
  }
  if (current >= 1) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`
      CREATE TABLE records (
        collection TEXT NOT NULL CHECK (collection IN ('projects', 'sessions', 'memories', 'settings', 'knowledge', 'artifacts')),
        id TEXT NOT NULL,
        record_key TEXT,
        revision INTEGER NOT NULL CHECK (revision > 0),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        body TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        PRIMARY KEY (collection, id)
      );
      CREATE UNIQUE INDEX records_natural_key ON records(collection, record_key) WHERE record_key IS NOT NULL;
      CREATE INDEX records_collection_updated ON records(collection, updated_at DESC, id);

      CREATE TABLE project_aliases (
        module TEXT NOT NULL,
        external_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (module, external_id)
      );
      CREATE INDEX project_aliases_project ON project_aliases(project_id);

      CREATE TABLE session_events (
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL CHECK (seq > 0),
        id TEXT NOT NULL,
        type TEXT NOT NULL,
        actor TEXT,
        at TEXT NOT NULL,
        payload TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        PRIMARY KEY (session_id, seq)
      );
      CREATE UNIQUE INDEX session_events_id ON session_events(id);

      CREATE TABLE record_history (
        collection TEXT NOT NULL,
        id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        action TEXT NOT NULL CHECK (action IN ('create', 'update', 'delete')),
        at TEXT NOT NULL,
        snapshot TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        PRIMARY KEY (collection, id, revision)
      );
    `);
    db.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)').run(1, new Date().toISOString());
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // The original error is the useful one.
    }
    throw error;
  }
}

function conflict(error: unknown): never {
  if (error instanceof Error && /UNIQUE constraint failed/i.test(error.message)) {
    throw new DataStoreError(409, 'conflict', 'a record with the same unique key already exists');
  }
  throw error;
}

type Row = Record<string, unknown>;

function recordFromRow(row: Row): StoredRecord {
  const collection = String(row.collection);
  if (!isCollection(collection)) throw new DataStoreError(500, 'corrupt_store', 'the data store contains an unknown collection');
  return {
    collection,
    id: String(row.id),
    key: row.record_key === null || row.record_key === undefined ? null : String(row.record_key),
    revision: Number(row.revision),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    body: JSON.parse(String(row.body)) as unknown,
  };
}

function eventFromRow(row: Row): StoredSessionEvent {
  const sessionId = String(row.session_id);
  const seq = Number(row.seq);
  return {
    sessionId,
    seq,
    cursor: `${sessionId}:${seq}`,
    id: String(row.id),
    type: String(row.type),
    actor: row.actor === null || row.actor === undefined ? null : String(row.actor),
    at: String(row.at),
    payload: JSON.parse(String(row.payload)) as unknown,
    contentHash: String(row.content_hash),
  };
}

export class BaseDataStore {
  readonly file: string;
  private db: DatabaseSync;
  private identity: string;
  private closed = false;

  private constructor(file: string) {
    this.file = file;
    this.db = connect(file);
    this.identity = fileIdentitySync(file);
  }

  /** Fails closed when a restore replaced the file underneath another process. */
  private ensureCurrent(): void {
    if (this.closed) throw new DataStoreError(503, 'store_closed', 'the data store is closed');
    if (fileIdentitySync(this.file) !== this.identity) {
      throw new DataStoreError(409, 'store_replaced', 'the data store file was replaced; reopen it before reading or writing');
    }
  }

  static async open(file: string): Promise<BaseDataStore> {
    const directory = path.dirname(file);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const canonical = await realpath(directory);
    if (canonical !== directory) throw new DataStoreError(500, 'unsafe_store_path', 'the data store directory must not be a symlink');
    await chmod(directory, 0o700);
    const existing = await lstat(file).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? null : Promise.reject(error)));
    if (existing !== null && (existing.isSymbolicLink() || !existing.isFile())) throw new DataStoreError(500, 'unsafe_store_path', 'the data store is not a regular file');
    if (existing === null) {
      // Create the file without following a symlink before SQLite sees the path.
      const handle = await open(file, 'a', 0o600);
      await handle.close();
    }
    await chmod(file, 0o600);
    const store = new BaseDataStore(file);
    // The first schema migration is a write too, so two newly started processes
    // serialize it through the same lock protocol as every later write.
    await withFileLock(file, () => {
      migrate(store.db);
    });
    return store;
  }

  /** Replaces the database file while the caller holds the store lock, then reopens it. */
  async replaceWithBackupFile(backupFile: string, temporary: string): Promise<void> {
    this.db.close();
    try {
      await copyFile(backupFile, temporary);
      await chmod(temporary, 0o600);
      await rename(temporary, this.file);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {});
      this.db = connect(this.file);
      migrate(this.db);
      this.identity = fileIdentitySync(this.file);
      throw error;
    }
    this.db = connect(this.file);
    migrate(this.db);
    this.identity = fileIdentitySync(this.file);
  }

  close(): void {
    if (!this.closed) this.db.close();
    this.closed = true;
  }

  schemaVersion(): number {
    this.ensureCurrent();
    const row = this.db.prepare('SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations').get() as { version?: unknown } | undefined;
    return Number(row?.version ?? 0);
  }

  private async write<T>(task: () => T): Promise<T> {
    if (this.closed) throw new DataStoreError(503, 'store_closed', 'the data store is closed');
    return withFileLock(this.file, () => {
      this.ensureCurrent();
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const result = task();
        this.db.exec('COMMIT');
        return result;
      } catch (error) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // Keep the original error.
        }
        throw error;
      }
    });
  }

  private insertHistory(record: StoredRecord, action: 'create' | 'update' | 'delete', at: string): void {
    const snapshot = JSON.stringify({ id: record.id, key: record.key, revision: record.revision, createdAt: record.createdAt, updatedAt: record.updatedAt, ...(record.body as Record<string, unknown>) });
    this.db
      .prepare('INSERT INTO record_history(collection, id, revision, action, at, snapshot, content_hash) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(record.collection, record.id, record.revision, action, at, snapshot, sha256(snapshot));
  }

  private insertRecord(record: StoredRecord): void {
    const body = JSON.stringify(record.body);
    this.db
      .prepare('INSERT INTO records(collection, id, record_key, revision, created_at, updated_at, body, content_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(record.collection, record.id, record.key, record.revision, record.createdAt, record.updatedAt, body, sha256(body));
    this.insertHistory(record, 'create', record.createdAt);
  }

  private updateRecordUnlocked(record: StoredRecord, expectedRevision: number): StoredRecord {
    const current = this.db.prepare('SELECT * FROM records WHERE collection = ? AND id = ?').get(record.collection, record.id);
    if (!current) throw new DataStoreError(404, 'not_found', 'the record does not exist');
    const existing = recordFromRow(current);
    if (existing.revision !== expectedRevision) throw new DataStoreError(409, 'revision_conflict', 'the record was changed by another writer; read it again and retry');
    const body = JSON.stringify(record.body);
    this.db
      .prepare('UPDATE records SET revision = ?, updated_at = ?, body = ?, content_hash = ? WHERE collection = ? AND id = ? AND revision = ?')
      .run(record.revision, record.updatedAt, body, sha256(body), record.collection, record.id, expectedRevision);
    this.insertHistory(record, 'update', record.updatedAt);
    return record;
  }

  async createRecord(record: Omit<StoredRecord, 'revision'>): Promise<StoredRecord> {
    const stored = { ...record, revision: 1 };
    return this.write(() => {
      try {
        this.insertRecord(stored);
      } catch (error) {
        conflict(error);
      }
      return stored;
    });
  }

  async updateRecord(record: StoredRecord, expectedRevision: number): Promise<StoredRecord> {
    return this.write(() => {
      try {
        return this.updateRecordUnlocked(record, expectedRevision);
      } catch (error) {
        conflict(error);
      }
    });
  }

  async deleteRecord(collection: DataCollection, id: string, expectedRevision: number): Promise<void> {
    await this.write(() => {
      const row = this.db.prepare('SELECT * FROM records WHERE collection = ? AND id = ?').get(collection, id);
      if (!row) throw new DataStoreError(404, 'not_found', 'the record does not exist');
      const existing = recordFromRow(row);
      if (existing.revision !== expectedRevision) throw new DataStoreError(409, 'revision_conflict', 'the record was changed by another writer; read it again and retry');
      const tombstone = { ...existing, revision: existing.revision + 1, updatedAt: new Date().toISOString() };
      this.insertHistory(tombstone, 'delete', tombstone.updatedAt);
      this.db.prepare('DELETE FROM records WHERE collection = ? AND id = ? AND revision = ?').run(collection, id, expectedRevision);
    });
  }

  getRecord(collection: DataCollection, id: string): StoredRecord | undefined {
    this.ensureCurrent();
    const row = this.db.prepare('SELECT * FROM records WHERE collection = ? AND id = ?').get(collection, id);
    return row ? recordFromRow(row) : undefined;
  }

  findRecord(collection: DataCollection, key: string): StoredRecord | undefined {
    this.ensureCurrent();
    const row = this.db.prepare('SELECT * FROM records WHERE collection = ? AND record_key = ?').get(collection, key);
    return row ? recordFromRow(row) : undefined;
  }

  listRecords(collection: DataCollection, limit: number, offset: number, projectId?: string): StoredRecord[] {
    this.ensureCurrent();
    if (projectId !== undefined) {
      return this.db
        .prepare("SELECT * FROM records WHERE collection = ? AND json_extract(body, '$.projectId') = ? ORDER BY updated_at DESC, id LIMIT ? OFFSET ?")
        .all(collection, projectId, limit, offset)
        .map(recordFromRow);
    }
    return this.db
      .prepare('SELECT * FROM records WHERE collection = ? ORDER BY updated_at DESC, id LIMIT ? OFFSET ?')
      .all(collection, limit, offset)
      .map(recordFromRow);
  }

  listSettingRecords(limit: number, offset: number, scope?: string): StoredRecord[] {
    this.ensureCurrent();
    if (scope === undefined) return this.listRecords('settings', limit, offset);
    return this.db.prepare("SELECT * FROM records WHERE collection = 'settings' AND json_extract(body, '$.scope') = ? ORDER BY updated_at DESC, id LIMIT ? OFFSET ?")
      .all(scope, limit, offset).map(recordFromRow);
  }

  history(collection: DataCollection, id: string): { revision: number; action: string; at: string; snapshot: unknown; contentHash: string }[] {
    this.ensureCurrent();
    return this.db
      .prepare('SELECT revision, action, at, snapshot, content_hash FROM record_history WHERE collection = ? AND id = ? ORDER BY revision')
      .all(collection, id)
      .map((row) => ({ revision: Number(row.revision), action: String(row.action), at: String(row.at), snapshot: JSON.parse(String(row.snapshot)), contentHash: String(row.content_hash) }));
  }

  private insertAliases(projectId: string, aliases: readonly ProjectAlias[]): void {
    for (const alias of aliases) this.db.prepare('INSERT INTO project_aliases(module, external_id, project_id, created_at) VALUES (?, ?, ?, ?)').run(alias.module, alias.externalId, projectId, alias.createdAt);
  }

  async createProject(record: Omit<StoredRecord, 'revision'>, aliases: readonly ProjectAlias[]): Promise<StoredRecord> {
    const stored = { ...record, revision: 1 };
    return this.write(() => {
      try {
        this.insertRecord(stored);
        this.insertAliases(stored.id, aliases);
      } catch (error) {
        conflict(error);
      }
      return stored;
    });
  }

  async updateProject(record: StoredRecord, aliases: readonly ProjectAlias[], expectedRevision: number): Promise<StoredRecord> {
    return this.write(() => {
      try {
        const updated = this.updateRecordUnlocked(record, expectedRevision);
        this.db.prepare('DELETE FROM project_aliases WHERE project_id = ?').run(record.id);
        this.insertAliases(record.id, aliases);
        return updated;
      } catch (error) {
        conflict(error);
      }
    });
  }

  aliases(projectId?: string): ProjectAlias[] {
    this.ensureCurrent();
    const rows = projectId === undefined
      ? this.db.prepare('SELECT * FROM project_aliases ORDER BY module, external_id').all()
      : this.db.prepare('SELECT * FROM project_aliases WHERE project_id = ? ORDER BY module, external_id').all(projectId);
    return rows.map((row) => ({ module: String(row.module), externalId: String(row.external_id), projectId: String(row.project_id), createdAt: String(row.created_at) }));
  }

  resolveProjectAlias(module: string, externalId: string): string | undefined {
    this.ensureCurrent();
    const row = this.db.prepare('SELECT project_id FROM project_aliases WHERE module = ? AND external_id = ?').get(module, externalId);
    return row ? String(row.project_id) : undefined;
  }

  async appendEvents(sessionId: string, events: readonly SessionEventInput[]): Promise<StoredSessionEvent[]> {
    if (events.length === 0) return [];
    return this.write(() => {
      const session = this.db.prepare("SELECT body FROM records WHERE collection = 'sessions' AND id = ?").get(sessionId);
      if (!session) throw new DataStoreError(404, 'not_found', 'the session does not exist');
      const status = (JSON.parse(String(session.body)) as { status?: unknown }).status;
      if (['completed', 'failed', 'cancelled', 'archived'].includes(String(status))) {
        throw new DataStoreError(409, 'session_closed', 'events cannot be appended to a closed session');
      }
      const row = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM session_events WHERE session_id = ?').get(sessionId) as { seq?: unknown };
      let seq = Number(row.seq ?? 0);
      const inserted: StoredSessionEvent[] = [];
      for (const event of events) {
        seq += 1;
        const payload = JSON.stringify(event.payload);
        const contentHash = sha256(payload);
        this.db.prepare('INSERT INTO session_events(session_id, seq, id, type, actor, at, payload, content_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(sessionId, seq, event.id, event.type, event.actor, event.at, payload, contentHash);
        inserted.push({ ...event, sessionId, seq, cursor: `${sessionId}:${seq}`, contentHash });
      }
      return inserted;
    });
  }

  sessionEvents(sessionId: string, after: number, limit: number): { events: StoredSessionEvent[]; latestSeq: number } {
    this.ensureCurrent();
    const events = this.db.prepare('SELECT * FROM session_events WHERE session_id = ? AND seq > ? ORDER BY seq LIMIT ?').all(sessionId, after, limit).map(eventFromRow);
    const row = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM session_events WHERE session_id = ?').get(sessionId) as { seq?: unknown };
    return { events, latestSeq: Number(row.seq ?? 0) };
  }

  counts(): Record<DataCollection, number> {
    this.ensureCurrent();
    const counts = Object.fromEntries(DATA_COLLECTIONS.map((collection) => [collection, 0])) as Record<DataCollection, number>;
    for (const row of this.db.prepare('SELECT collection, COUNT(*) AS count FROM records GROUP BY collection').all()) {
      const collection = String(row.collection);
      if (isCollection(collection)) counts[collection] = Number(row.count);
    }
    return counts;
  }

  async createBackup(backupRoot: string, now: () => Date = () => new Date()): Promise<{ id: string; path: string; manifest: BackupManifest }> {
    const id = `${now().toISOString().replace(/[:.]/g, '-')}-${randomUUID()}`;
    const final = path.join(backupRoot, id);
    const temporary = path.join(backupRoot, `.${id}.tmp`);
    await mkdir(backupRoot, { recursive: true, mode: 0o700 });
    const canonical = await realpath(backupRoot);
    if (canonical !== backupRoot) throw new DataStoreError(500, 'unsafe_backup_path', 'the backup directory must not be a symlink');
    await chmod(backupRoot, 0o700);
    try {
      return await withFileLock(this.file, async () => {
        this.ensureCurrent();
        await mkdir(temporary, { mode: 0o700 });
        await chmod(temporary, 0o700);
        const database = path.join(temporary, 'data.sqlite');
        await copyFile(this.file, database);
        await chmod(database, 0o600);
        const bytes = await readFile(database);
        const info = await stat(database);
        const manifest: BackupManifest = {
          format: 'devmoter-base-data-backup',
          version: 1,
          id,
          createdAt: now().toISOString(),
          schemaVersion: this.schemaVersion(),
          databaseFile: 'data.sqlite',
          bytes: info.size,
          sha256: sha256(bytes),
        };
        const manifestFile = path.join(temporary, 'manifest.json');
        await writeFile(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
        await chmod(manifestFile, 0o600);
        await rename(temporary, final);
        return { id, path: final, manifest };
      });
    } catch (error) {
      await rm(temporary, { recursive: true, force: true });
      throw error;
    }
  }
}

export async function openDataStore(file: string): Promise<BaseDataStore> {
  return BaseDataStore.open(path.resolve(file));
}

function parseManifest(value: unknown, directory: string): BackupManifest {
  const manifest = value as Partial<BackupManifest> | null;
  if (
    typeof manifest !== 'object' ||
    manifest === null ||
    manifest.format !== 'devmoter-base-data-backup' ||
    manifest.version !== 1 ||
    typeof manifest.id !== 'string' ||
    !/^[A-Za-z0-9._:-]{1,160}$/.test(manifest.id) ||
    typeof manifest.createdAt !== 'string' ||
    !Number.isFinite(Date.parse(manifest.createdAt)) ||
    typeof manifest.schemaVersion !== 'number' ||
    !Number.isInteger(manifest.schemaVersion) ||
    manifest.schemaVersion < 1 ||
    manifest.schemaVersion > DATA_SCHEMA_VERSION ||
    manifest.databaseFile !== 'data.sqlite' ||
    typeof manifest.bytes !== 'number' ||
    !Number.isSafeInteger(manifest.bytes) ||
    manifest.bytes < 0 ||
    typeof manifest.sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(manifest.sha256)
  ) {
    throw new DataStoreError(422, 'invalid_backup', `${directory} is not a valid DevMoter Base data backup`);
  }
  return manifest as BackupManifest;
}

export async function verifyDataBackup(directory: string): Promise<{ ok: true; id: string; schemaVersion: number; bytes: number; sha256: string }> {
  const root = path.resolve(directory);
  let manifestValue: unknown;
  try {
    manifestValue = JSON.parse(await readFile(path.join(root, 'manifest.json'), 'utf8'));
  } catch {
    throw new DataStoreError(422, 'invalid_backup', `${root} has no readable backup manifest`);
  }
  const manifest = parseManifest(manifestValue, root);
  const database = path.join(root, 'data.sqlite');
  const info = await lstat(database).catch(() => null);
  if (!info?.isFile() || info.isSymbolicLink()) throw new DataStoreError(422, 'invalid_backup', 'the backup database is not a regular file');
  if (info.size !== manifest.bytes) throw new DataStoreError(422, 'invalid_backup', 'the backup database size does not match its manifest');
  const bytes = await readFile(database);
  const hash = sha256(bytes);
  if (hash !== manifest.sha256) throw new DataStoreError(422, 'invalid_backup', 'the backup database hash does not match its manifest');
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    const integrity = db.prepare('PRAGMA integrity_check').get() as { integrity_check?: unknown } | undefined;
    if (integrity?.integrity_check !== 'ok') throw new DataStoreError(422, 'invalid_backup', 'the backup database fails SQLite integrity_check');
    const version = db.prepare('SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations').get() as { version?: unknown } | undefined;
    if (Number(version?.version ?? 0) !== manifest.schemaVersion) throw new DataStoreError(422, 'invalid_backup', 'the backup schema version does not match its manifest');
  } finally {
    db.close();
  }
  return { ok: true, id: manifest.id, schemaVersion: manifest.schemaVersion, bytes: manifest.bytes, sha256: manifest.sha256 };
}

/** Replaces the store file with a verified backup and re-runs migrations before use. */
export async function restoreDataBackup(store: BaseDataStore, directory: string): Promise<{ ok: true; id: string; schemaVersion: number }> {
  const checked = await verifyDataBackup(directory);
  const backupFile = path.join(path.resolve(directory), 'data.sqlite');
  return withFileLock(store.file, async () => {
    const temporary = `${store.file}.restore-${process.pid}-${randomUUID()}.tmp`;
    await store.replaceWithBackupFile(backupFile, temporary);
    return { ok: true, id: checked.id, schemaVersion: checked.schemaVersion };
  });
}


/** Offline recovery does not open the potentially damaged destination database. */
export async function restoreDataBackupOffline(file: string, directory: string): Promise<{ ok: true; id: string; schemaVersion: number }> {
  file = path.resolve(file);
  const parent = path.dirname(file);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  if (await realpath(parent) !== parent) throw new DataStoreError(500, 'unsafe_store_path', 'the data store directory must not be a symlink');
  return withFileLock(file, async () => {
    const existing = await lstat(file).catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? null : Promise.reject(error));
    if (existing && (!existing.isFile() || existing.isSymbolicLink())) throw new DataStoreError(500, 'unsafe_store_path', 'the data store is not a regular file');
    const checked = await verifyDataBackup(directory);
    const temporary = `${file}.restore-${process.pid}-${randomUUID()}.tmp`;
    try {
      await copyFile(path.join(path.resolve(directory), 'data.sqlite'), temporary, constants.COPYFILE_EXCL);
      await chmod(temporary, 0o600);
      // Check the actual staged bytes again before any migration or replacement.
      if (sha256(await readFile(temporary)) !== checked.sha256) throw new DataStoreError(422, 'invalid_backup', 'backup changed during staging');
      const db = connect(temporary);
      try { migrate(db); } finally { db.close(); }
      // An outstanding rollback journal could be replayed onto the restored file.
      // Refuse rather than delete it or replace a store whose recovery is in progress.
      for (const suffix of ['-journal', '-wal', '-shm']) {
        const sidecar = await lstat(file + suffix).catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? null : Promise.reject(error));
        if (sidecar) throw new DataStoreError(409, 'store_busy', 'stop BASE and resolve outstanding SQLite sidecar files before offline restore');
      }
      await rename(temporary, file);
      return { ok: true, id: checked.id, schemaVersion: DATA_SCHEMA_VERSION };
    } finally {
      await rm(temporary, { force: true }).catch(() => {});
    }
  });
}
