// BASE-local validation and semantics for the shared data foundation.
// The cross-module contract for these resources is deliberately deferred in
// integration contract v1; see docs/integration-contract-requirements.md.
// Validated product-data operations on top of the durable store.
//
// These types are the module-local implementation of the data foundation. They
// intentionally stay in modules/base until the shared integration contracts are
// published; packages/contracts must not import them. The validators are strict
// because other modules are not allowed to use SQL directly: malformed references,
// oversized payloads, unsafe keys and secret-looking fields are rejected here.

import { randomUUID } from 'node:crypto';

import {
  BaseDataStore,
  DataStoreError,
  DATA_SCHEMA_VERSION,
  type DataCollection,
  type ProjectAlias,
  type SessionEventInput,
  type StoredRecord,
} from './store.ts';

const COLLECTIONS = new Set<string>(['projects', 'sessions', 'memories', 'settings', 'knowledge', 'artifacts']);
const MUTABLE = new Set<string>(['projects', 'sessions', 'memories', 'knowledge', 'artifacts']);
const DELETABLE = new Set<string>(['memories', 'knowledge', 'artifacts']);
const SECRET_KEY = /(?:api[_-]?key|token|secret|password|passwd|credential|private[_-]?key|access[_-]?key|session[_-]?key)/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PROJECT_KEY = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const MODULE_ID = /^[a-z][a-z0-9-]{0,63}$/;
const KIND = /^[a-z][a-z0-9-]{0,63}$/;
const SETTING_SCOPE = /^(user|module|project):[A-Za-z0-9][A-Za-z0-9._~-]{0,119}$/;
const SETTING_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const DIGEST = /^(sha256:[0-9a-f]{64}|sha512:[0-9a-f]{128})$/;
const SESSION_STATUSES = new Set(['active', 'completed', 'failed', 'cancelled', 'archived']);
const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'archived']);

export interface ListResult {
  items: Record<string, unknown>[];
  limit: number;
  offset: number;
}

export class DataService {
  private readonly store: BaseDataStore;
  private readonly now: () => Date;

  constructor(store: BaseDataStore, now: () => Date = () => new Date()) {
    this.store = store;
    this.now = now;
  }

  overview(): Record<string, unknown> {
    return {
      service: 'devmoter-base-data',
      version: 1,
      schemaVersion: this.store.schemaVersion(),
      migrations: { current: this.store.schemaVersion(), latest: DATA_SCHEMA_VERSION },
      collections: this.store.counts(),
      durability: { writeTransactions: 'IMMEDIATE', sqliteJournalMode: 'DELETE', synchronous: 'FULL', revisionHistory: true },
      boundaries: ['artifact-content-not-stored', 'secrets-belong-in-security-agent', 'raw-sql-not-exposed-by-data-api'],
    };
  }

  schemaVersion(): number {
    return this.store.schemaVersion();
  }

  async create(collection: DataCollection, input: unknown): Promise<Record<string, unknown>> {
    if (collection === 'settings') throw bad('collection', 'wrong_collection', 'settings use PUT /v1/data/settings/:scope/:key');
    const object = objectInput(input);
    const at = this.now().toISOString();
    if (collection === 'projects') {
      const parsed = await this.projectBody(object, undefined);
      const record = { collection, id: randomUUID(), key: parsed.key, createdAt: at, updatedAt: at, body: parsed.body };
      const stored = await this.store.createProject(record, parsed.aliases.map((alias) => ({ ...alias, projectId: record.id, createdAt: at })));
      return this.projectOut(stored);
    }
    const body = collection === 'sessions'
      ? await this.sessionCreateBody(object)
      : collection === 'memories'
        ? await this.memoryCreateBody(object)
        : collection === 'knowledge'
          ? await this.knowledgeCreateBody(object)
          : await this.artifactCreateBody(object);
    const record = { collection, id: randomUUID(), key: null, createdAt: at, updatedAt: at, body };
    return recordOut(await this.store.createRecord(record));
  }

  async get(collection: DataCollection, id: string): Promise<Record<string, unknown>> {
    if (!COLLECTIONS.has(collection)) throw bad('collection', 'unknown_collection', 'unknown data collection');
    const record = this.store.getRecord(collection, id) ?? (collection === 'projects' ? this.store.findRecord('projects', id) : undefined);
    if (!record) throw new DataStoreError(404, 'not_found', 'the record does not exist');
    return collection === 'projects' ? this.projectOut(record) : recordOut(record);
  }

  async list(collection: DataCollection, query: URLSearchParams): Promise<ListResult> {
    if (!COLLECTIONS.has(collection)) throw bad('collection', 'unknown_collection', 'unknown data collection');
    if (collection === 'settings') throw bad('collection', 'wrong_collection', 'settings use GET /v1/data/settings?scope=...');
    const { limit, offset } = page(query);
    let projectId: string | undefined;
    if (collection === 'memories' || collection === 'knowledge' || collection === 'artifacts') {
      const project = query.get('projectId');
      if (project !== null) projectId = (await this.projectReference(project, 'projectId')) ?? undefined;
    }
    const records = this.store.listRecords(collection, limit + 1, offset, projectId);
    const items = records.slice(0, limit).map((record) => (collection === 'projects' ? this.projectOut(record) : recordOut(record)));
    return { items, limit, offset };
  }

  async update(collection: DataCollection, id: string, input: unknown): Promise<Record<string, unknown>> {
    if (!MUTABLE.has(collection)) throw bad('collection', 'immutable_collection', 'this collection cannot be updated through this route');
    const object = objectInput(input);
    const expectedRevision = revision(object.expectedRevision);
    delete object.expectedRevision;
    const current = this.store.getRecord(collection, id);
    if (!current) throw new DataStoreError(404, 'not_found', 'the record does not exist');
    const at = this.now().toISOString();
    if (collection === 'projects') {
      const parsed = await this.projectBody(object, current);
      const next: StoredRecord = { ...current, revision: current.revision + 1, updatedAt: at, body: parsed.body };
      const aliases = parsed.aliases.map((alias) => ({ ...alias, projectId: id, createdAt: at }));
      return this.projectOut(await this.store.updateProject(next, aliases, expectedRevision));
    }
    const body = collection === 'sessions'
      ? this.sessionPatchBody(object, current)
      : collection === 'memories'
        ? this.memoryPatchBody(object, current)
        : collection === 'knowledge'
          ? this.knowledgePatchBody(object, current)
          : this.artifactPatchBody(object, current);
    const next: StoredRecord = { ...current, revision: current.revision + 1, updatedAt: at, body };
    return recordOut(await this.store.updateRecord(next, expectedRevision));
  }

  async remove(collection: DataCollection, id: string, query: URLSearchParams): Promise<{ ok: true }> {
    if (!DELETABLE.has(collection)) throw bad('collection', 'not_deletable', 'projects and sessions are retained; archive or close them instead, and settings use their own delete route');
    await this.store.deleteRecord(collection, id, revision(query.get('expectedRevision')));
    return { ok: true };
  }

  history(collection: DataCollection, id: string): { items: unknown[] } {
    if (!COLLECTIONS.has(collection)) throw bad('collection', 'unknown_collection', 'unknown data collection');
    const items = this.store.history(collection, id);
    if (items.length === 0) throw new DataStoreError(404, 'not_found', 'the record does not exist');
    return { items };
  }

  async resolveProject(module: string, externalId: string): Promise<Record<string, unknown>> {
    if (!MODULE_ID.test(module)) throw bad('module', 'invalid_identifier', 'module must be a lowercase module identifier');
    const projectId = this.store.resolveProjectAlias(module, externalId);
    if (!projectId) throw new DataStoreError(404, 'not_found', 'no project is registered for that module alias');
    return this.get('projects', projectId);
  }

  async appendEvents(sessionId: string, input: unknown): Promise<Record<string, unknown>> {
    const session = this.store.getRecord('sessions', sessionId);
    if (!session) throw new DataStoreError(404, 'not_found', 'the session does not exist');
    if (TERMINAL.has(String((session.body as { status?: unknown }).status))) throw new DataStoreError(409, 'session_closed', 'events cannot be appended to a closed session');
    const object = objectInput(input);
    only(object, ['events']);
    if (!Array.isArray(object.events) || object.events.length === 0 || object.events.length > 100) throw bad('events', 'invalid_events', 'events must be a non-empty array of at most 100 events');
    let encoded = 0;
    const events: SessionEventInput[] = object.events.map((value, index) => {
      const event = objectInput(value, `events[${index}]`);
      only(event, ['type', 'actor', 'payload', 'at'], `events[${index}]`);
      const type = text(event.type, `events[${index}].type`, 1, 80);
      if (!/^[a-z0-9][a-z0-9._-]*$/i.test(type)) throw bad(`events[${index}].type`, 'invalid_identifier', 'event type contains unsupported characters');
      const actor = event.actor === undefined || event.actor === null ? null : text(event.actor, `events[${index}].actor`, 1, 120);
      const at = event.at === undefined ? this.now().toISOString() : timestamp(event.at, `events[${index}].at`);
      const payload = event.payload === undefined ? {} : jsonValue(event.payload, `events[${index}].payload`, 256 * 1024);
      encoded += Buffer.byteLength(JSON.stringify(payload));
      if (encoded > 768 * 1024) throw bad('events', 'too_large', 'the event batch payload is too large');
      return { id: randomUUID(), type, actor, at, payload };
    });
    const stored = await this.store.appendEvents(sessionId, events);
    const latest = this.store.sessionEvents(sessionId, 0, 1).latestSeq;
    return { sessionId, events: stored, latestSeq: latest, cursor: stored.at(-1)?.cursor ?? `${sessionId}:0` };
  }

  events(sessionId: string, query: URLSearchParams): Record<string, unknown> {
    if (!this.store.getRecord('sessions', sessionId)) throw new DataStoreError(404, 'not_found', 'the session does not exist');
    const after = cursorSeq(query.get('after'));
    const limit = integer(query.get('limit'), 1, 500, 100, 'limit');
    const result = this.store.sessionEvents(sessionId, after, limit);
    return { sessionId, events: result.events, latestSeq: result.latestSeq, nextCursor: result.events.length === limit ? result.events.at(-1)?.cursor : null };
  }

  async putSetting(scopeInput: string, keyInput: string, input: unknown): Promise<Record<string, unknown>> {
    const scope = settingScope(scopeInput);
    const key = settingKey(keyInput);
    const object = objectInput(input);
    only(object, ['value', 'expectedRevision']);
    const value = jsonValue(object.value, 'value', 64 * 1024);
    const natural = `${scope}/${key}`;
    const current = this.store.findRecord('settings', natural);
    const at = this.now().toISOString();
    if (!current) {
      if (object.expectedRevision !== undefined && object.expectedRevision !== 0) throw new DataStoreError(409, 'revision_conflict', 'the setting does not exist yet');
      const record = { collection: 'settings' as const, id: randomUUID(), key: natural, createdAt: at, updatedAt: at, body: { scope, key, value } };
      return recordOut(await this.store.createRecord(record));
    }
    const expected = revision(object.expectedRevision);
    const next: StoredRecord = { ...current, revision: current.revision + 1, updatedAt: at, body: { scope, key, value } };
    return recordOut(await this.store.updateRecord(next, expected));
  }

  getSetting(scopeInput: string, keyInput: string): Record<string, unknown> {
    const record = this.store.findRecord('settings', `${settingScope(scopeInput)}/${settingKey(keyInput)}`);
    if (!record) throw new DataStoreError(404, 'not_found', 'the setting does not exist');
    return recordOut(record);
  }

  listSettings(query: URLSearchParams): ListResult {
    const scope = query.get('scope');
    if (scope !== null) settingScope(scope);
    const { limit, offset } = page(query);
    const records = this.store.listRecords('settings', 500, 0).filter((record) => scope === null || (record.body as { scope?: unknown }).scope === scope);
    return { items: records.slice(offset, offset + limit).map(recordOut), limit, offset };
  }

  async deleteSetting(scopeInput: string, keyInput: string, query: URLSearchParams): Promise<{ ok: true }> {
    const record = this.store.findRecord('settings', `${settingScope(scopeInput)}/${settingKey(keyInput)}`);
    if (!record) throw new DataStoreError(404, 'not_found', 'the setting does not exist');
    await this.store.deleteRecord('settings', record.id, revision(query.get('expectedRevision')));
    return { ok: true };
  }

  private projectOut(record: StoredRecord): Record<string, unknown> {
    const aliases = this.store.aliases(record.id).map(({ module, externalId }) => ({ module, externalId }));
    return { ...recordOut(record), aliases };
  }

  private async projectReference(value: unknown, field: string): Promise<string | null> {
    if (value === undefined || value === null) return null;
    const reference = text(value, field, 1, 160);
    const direct = UUID.test(reference) ? this.store.getRecord('projects', reference) : undefined;
    const byKey = direct ?? this.store.findRecord('projects', reference);
    if (!byKey) throw new DataStoreError(422, 'reference_not_found', `${field} does not identify a project`);
    return byKey.id;
  }

  private async references(projectValue: unknown, sessionValue: unknown): Promise<{ projectId: string | null; sessionId: string | null }> {
    const projectId = await this.projectReference(projectValue, 'projectId');
    let sessionId: string | null = null;
    if (sessionValue !== undefined && sessionValue !== null) {
      const candidate = text(sessionValue, 'sessionId', 1, 80);
      const session = UUID.test(candidate) ? this.store.getRecord('sessions', candidate) : undefined;
      if (!session) throw new DataStoreError(422, 'reference_not_found', 'sessionId does not identify a session');
      sessionId = session.id;
      const sessionProject = (session.body as { projectId?: unknown }).projectId ?? null;
      if (projectId !== null && sessionProject !== projectId) throw new DataStoreError(422, 'reference_conflict', 'projectId does not match the project of sessionId');
    }
    return { projectId: projectId ?? ((sessionId && ((this.store.getRecord('sessions', sessionId)?.body as { projectId?: unknown }).projectId as string | null)) || null), sessionId };
  }

  private async projectBody(input: Record<string, unknown>, current: StoredRecord | undefined): Promise<{ key: string; body: Record<string, unknown>; aliases: Omit<ProjectAlias, 'projectId' | 'createdAt'>[] }> {
    const existing = current?.body as Record<string, unknown> | undefined;
    if (current) only(input, ['name', 'rootPath', 'metadata', 'archived', 'aliases', 'expectedRevision']);
    else only(input, ['key', 'name', 'rootPath', 'metadata', 'archived', 'aliases']);
    const key = current ? current.key ?? '' : projectKey(input.key);
    const name = input.name === undefined ? (current ? String(existing?.name ?? '') : text(undefined, 'name', 1, 200)) : text(input.name, 'name', 1, 200);
    const rootPath = input.rootPath === undefined ? (existing?.rootPath ?? null) : nullableText(input.rootPath, 'rootPath', 1024);
    const metadata = input.metadata === undefined ? (existing?.metadata ?? {}) : jsonObject(input.metadata, 'metadata', 16 * 1024);
    const archived = input.archived === undefined ? Boolean(existing?.archived ?? false) : booleanValue(input.archived, 'archived');
    const aliases = input.aliases === undefined ? (current ? this.store.aliases(current.id).map(({ module, externalId }) => ({ module, externalId })) : []) : projectAliases(input.aliases);
    return { key, body: { key, name, rootPath, metadata, archived }, aliases };
  }

  private async sessionCreateBody(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    only(input, ['module', 'agent', 'projectId', 'title', 'metadata', 'startedAt']);
    const { projectId } = await this.references(input.projectId, null);
    return {
      module: moduleId(input.module, 'module'),
      agent: input.agent === undefined || input.agent === null ? null : text(input.agent, 'agent', 1, 120),
      projectId,
      title: text(input.title, 'title', 1, 200),
      status: 'active',
      startedAt: input.startedAt === undefined ? this.now().toISOString() : timestamp(input.startedAt, 'startedAt'),
      endedAt: null,
      metadata: input.metadata === undefined ? {} : jsonObject(input.metadata, 'metadata', 16 * 1024),
    };
  }

  private sessionPatchBody(input: Record<string, unknown>, current: StoredRecord): Record<string, unknown> {
    only(input, ['title', 'status', 'endedAt', 'metadata', 'expectedRevision']);
    const existing = { ...(current.body as Record<string, unknown>) };
    if (input.title !== undefined) existing.title = text(input.title, 'title', 1, 200);
    if (input.metadata !== undefined) existing.metadata = jsonObject(input.metadata, 'metadata', 16 * 1024);
    if (input.status !== undefined) {
      const status = text(input.status, 'status', 1, 30);
      if (!SESSION_STATUSES.has(status)) throw bad('status', 'invalid_status', 'status must be active, completed, failed, cancelled or archived');
      const before = String(existing.status);
      if (TERMINAL.has(before) && status === 'active') throw new DataStoreError(409, 'invalid_transition', 'a closed session cannot become active again');
      existing.status = status;
      if (TERMINAL.has(status) && existing.endedAt === null) existing.endedAt = this.now().toISOString();
    }
    if (input.endedAt !== undefined) existing.endedAt = nullableTimestamp(input.endedAt, 'endedAt');
    return existing;
  }

  private async memoryCreateBody(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    only(input, ['agent', 'kind', 'content', 'projectId', 'sessionId', 'tags', 'pinned', 'expiresAt', 'metadata']);
    const refs = await this.references(input.projectId, input.sessionId);
    return {
      agent: text(input.agent, 'agent', 1, 120),
      kind: kind(input.kind, 'kind'),
      content: text(input.content, 'content', 1, 256 * 1024, true),
      ...refs,
      tags: input.tags === undefined ? [] : tags(input.tags),
      pinned: input.pinned === undefined ? false : booleanValue(input.pinned, 'pinned'),
      expiresAt: input.expiresAt === undefined || input.expiresAt === null ? null : timestamp(input.expiresAt, 'expiresAt'),
      metadata: input.metadata === undefined ? {} : jsonObject(input.metadata, 'metadata', 16 * 1024),
    };
  }

  private memoryPatchBody(input: Record<string, unknown>, current: StoredRecord): Record<string, unknown> {
    only(input, ['content', 'tags', 'pinned', 'expiresAt', 'metadata', 'expectedRevision']);
    const existing = { ...(current.body as Record<string, unknown>) };
    if (input.content !== undefined) existing.content = text(input.content, 'content', 1, 256 * 1024, true);
    if (input.tags !== undefined) existing.tags = tags(input.tags);
    if (input.pinned !== undefined) existing.pinned = booleanValue(input.pinned, 'pinned');
    if (input.expiresAt !== undefined) existing.expiresAt = input.expiresAt === null ? null : timestamp(input.expiresAt, 'expiresAt');
    if (input.metadata !== undefined) existing.metadata = jsonObject(input.metadata, 'metadata', 16 * 1024);
    return existing;
  }

  private async knowledgeCreateBody(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    only(input, ['projectId', 'title', 'content', 'pinned', 'metadata']);
    return {
      projectId: await this.projectReference(input.projectId, 'projectId'),
      title: text(input.title, 'title', 1, 200),
      content: text(input.content, 'content', 1, 1024 * 1024, true),
      pinned: input.pinned === undefined ? false : booleanValue(input.pinned, 'pinned'),
      metadata: input.metadata === undefined ? {} : jsonObject(input.metadata, 'metadata', 16 * 1024),
    };
  }

  private knowledgePatchBody(input: Record<string, unknown>, current: StoredRecord): Record<string, unknown> {
    only(input, ['title', 'content', 'pinned', 'metadata', 'expectedRevision']);
    const existing = { ...(current.body as Record<string, unknown>) };
    if (input.title !== undefined) existing.title = text(input.title, 'title', 1, 200);
    if (input.content !== undefined) existing.content = text(input.content, 'content', 1, 1024 * 1024, true);
    if (input.pinned !== undefined) existing.pinned = booleanValue(input.pinned, 'pinned');
    if (input.metadata !== undefined) existing.metadata = jsonObject(input.metadata, 'metadata', 16 * 1024);
    return existing;
  }

  private async artifactCreateBody(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    only(input, ['module', 'kind', 'name', 'projectId', 'sessionId', 'uri', 'digest', 'sizeBytes', 'metadata']);
    const refs = await this.references(input.projectId, input.sessionId);
    return {
      module: moduleId(input.module, 'module'),
      kind: kind(input.kind, 'kind'),
      name: text(input.name, 'name', 1, 240),
      ...refs,
      uri: input.uri === undefined || input.uri === null ? null : text(input.uri, 'uri', 1, 1024),
      digest: input.digest === undefined || input.digest === null ? null : digest(input.digest),
      sizeBytes: input.sizeBytes === undefined || input.sizeBytes === null ? null : integerValue(input.sizeBytes, 'sizeBytes', 0, Number.MAX_SAFE_INTEGER),
      metadata: input.metadata === undefined ? {} : jsonObject(input.metadata, 'metadata', 16 * 1024),
    };
  }

  private artifactPatchBody(input: Record<string, unknown>, current: StoredRecord): Record<string, unknown> {
    only(input, ['name', 'uri', 'digest', 'sizeBytes', 'metadata', 'expectedRevision']);
    const existing = { ...(current.body as Record<string, unknown>) };
    if (input.name !== undefined) existing.name = text(input.name, 'name', 1, 240);
    if (input.uri !== undefined) existing.uri = input.uri === null ? null : text(input.uri, 'uri', 1, 1024);
    if (input.digest !== undefined) existing.digest = input.digest === null ? null : digest(input.digest);
    if (input.sizeBytes !== undefined) existing.sizeBytes = input.sizeBytes === null ? null : integerValue(input.sizeBytes, 'sizeBytes', 0, Number.MAX_SAFE_INTEGER);
    if (input.metadata !== undefined) existing.metadata = jsonObject(input.metadata, 'metadata', 16 * 1024);
    return existing;
  }
}

function recordOut(record: StoredRecord): Record<string, unknown> {
  return {
    id: record.id,
    ref: `base://${record.collection}/${record.id}`,
    revision: record.revision,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(record.body as Record<string, unknown>),
  };
}

function bad(path: string, code: string, message: string): DataStoreError {
  return new DataStoreError(400, code, `${path}: ${message}`);
}

function objectInput(value: unknown, path = 'body'): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw bad(path, 'invalid_object', 'must be an object');
  return { ...(value as Record<string, unknown>) };
}

function only(object: Record<string, unknown>, allowed: readonly string[], path = 'body'): void {
  for (const key of Object.keys(object)) if (!allowed.includes(key)) throw bad(`${path}.${key}`, 'unexpected_field', 'unexpected field');
}

function text(value: unknown, path: string, min: number, max: number, multiline = false): string {
  if (typeof value !== 'string' || value.length < min || Buffer.byteLength(value) > max) throw bad(path, 'invalid_text', `must be text between ${min} and ${max} bytes`);
  const control = multiline ? /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u : /[\u0000-\u001F\u007F]/u;
  if (control.test(value)) throw bad(path, 'invalid_text', 'must not contain control characters');
  return value;
}

function nullableText(value: unknown, path: string, max: number): string | null {
  return value === null ? null : text(value, path, 1, max);
}

function timestamp(value: unknown, path: string): string {
  const result = text(value, path, 1, 80);
  if (!Number.isFinite(Date.parse(result))) throw bad(path, 'invalid_timestamp', 'must be an ISO timestamp');
  return new Date(result).toISOString();
}

function nullableTimestamp(value: unknown, path: string): string | null {
  return value === null ? null : timestamp(value, path);
}

function booleanValue(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') throw bad(path, 'invalid_boolean', 'must be a boolean');
  return value;
}

function integerValue(value: unknown, path: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw bad(path, 'invalid_integer', `must be an integer between ${min} and ${max}`);
  return value;
}

function integer(textValue: string | null, min: number, max: number, fallback: number, path: string): number {
  if (textValue === null) return fallback;
  if (!/^[0-9]+$/.test(textValue)) throw bad(path, 'invalid_integer', 'must be a non-negative integer');
  return integerValue(Number(textValue), path, min, max);
}

function revision(value: unknown): number {
  if (typeof value === 'string' && /^[0-9]+$/.test(value)) return integerValue(Number(value), 'expectedRevision', 1, Number.MAX_SAFE_INTEGER);
  return integerValue(value, 'expectedRevision', 1, Number.MAX_SAFE_INTEGER);
}

function page(query: URLSearchParams): { limit: number; offset: number } {
  return { limit: integer(query.get('limit'), 1, 200, 100, 'limit'), offset: integer(query.get('offset'), 0, Number.MAX_SAFE_INTEGER, 0, 'offset') };
}

function cursorSeq(cursor: string | null): number {
  if (cursor === null) return 0;
  const seq = cursor.split(':').at(-1) ?? '';
  if (!/^[0-9]+$/.test(seq)) throw bad('after', 'invalid_cursor', 'must be an event cursor returned by this API');
  return Number(seq);
}

function jsonValue(value: unknown, path: string, maxBytes: number, depth = 0): unknown {
  if (depth > 8) throw bad(path, 'too_deep', 'JSON values may be at most 8 levels deep');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    checkJsonSize(value, path, maxBytes);
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw bad(path, 'invalid_json', 'numbers must be finite');
    checkJsonSize(value, path, maxBytes);
    return value;
  }
  if (Array.isArray(value)) {
    const out = value.map((item, index) => jsonValue(item, `${path}[${index}]`, maxBytes, depth + 1));
    checkJsonSize(out, path, maxBytes);
    return out;
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY.test(key)) throw bad(`${path}.${key}`, 'secret_field', 'secret-looking fields are forbidden; store secrets in Security Agent');
      out[key] = jsonValue(item, `${path}.${key}`, maxBytes, depth + 1);
    }
    checkJsonSize(out, path, maxBytes);
    return out;
  }
  throw bad(path, 'invalid_json', 'must be a JSON value');
}

function checkJsonSize(value: unknown, path: string, maxBytes: number): void {
  let encoded: string;
  try {
    encoded = JSON.stringify(value);
  } catch {
    throw bad(path, 'invalid_json', 'must be serializable JSON');
  }
  if (Buffer.byteLength(encoded) > maxBytes) throw bad(path, 'too_large', `encoded JSON is limited to ${maxBytes} bytes`);
}

function jsonObject(value: unknown, path: string, maxBytes: number): Record<string, unknown> {
  if (SECRET_KEY.test(path.split('.').at(-1) ?? '')) throw bad(path, 'secret_field', 'secret-looking fields are forbidden');
  const checked = jsonValue(value, path, maxBytes);
  if (typeof checked !== 'object' || checked === null || Array.isArray(checked)) throw bad(path, 'invalid_object', 'must be an object');
  return checked as Record<string, unknown>;
}

function projectKey(value: unknown): string {
  const key = text(value, 'key', 1, 128);
  if (!PROJECT_KEY.test(key)) throw bad('key', 'invalid_identifier', 'project keys use lowercase letters, digits, dot, underscore and hyphen');
  return key;
}

function moduleId(value: unknown, path: string): string {
  const id = text(value, path, 1, 64);
  if (!MODULE_ID.test(id)) throw bad(path, 'invalid_identifier', 'must be a lowercase module identifier');
  return id;
}

function kind(value: unknown, path: string): string {
  const result = text(value, path, 1, 64);
  if (!KIND.test(result)) throw bad(path, 'invalid_identifier', 'must be a lowercase kind identifier');
  return result;
}

function digest(value: unknown): string {
  const result = text(value, 'digest', 1, 140);
  if (!DIGEST.test(result)) throw bad('digest', 'invalid_digest', 'digest must be sha256:<64 lowercase hex> or sha512:<128 lowercase hex>');
  return result;
}

function tags(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 32) throw bad('tags', 'invalid_tags', 'tags must be an array of at most 32 strings');
  return value.map((item, index) => text(item, `tags[${index}]`, 1, 80));
}

function projectAliases(value: unknown): Omit<ProjectAlias, 'projectId' | 'createdAt'>[] {
  if (!Array.isArray(value) || value.length > 32) throw bad('aliases', 'invalid_aliases', 'aliases must be an array of at most 32 entries');
  const seen = new Set<string>();
  return value.map((item, index) => {
    const object = objectInput(item, `aliases[${index}]`);
    only(object, ['module', 'externalId'], `aliases[${index}]`);
    const module = moduleId(object.module, `aliases[${index}].module`);
    const externalId = text(object.externalId, `aliases[${index}].externalId`, 1, 200);
    const unique = `${module}\0${externalId}`;
    if (seen.has(unique)) throw bad(`aliases[${index}]`, 'duplicate_alias', 'duplicate project alias');
    seen.add(unique);
    return { module, externalId };
  });
}

function settingScope(value: unknown): string {
  const scope = text(value, 'scope', 1, 128);
  if (!SETTING_SCOPE.test(scope)) throw bad('scope', 'invalid_scope', 'scope must be user:<id>, module:<id> or project:<id>');
  return scope;
}

function settingKey(value: unknown): string {
  const key = text(value, 'key', 1, 128);
  if (!SETTING_KEY.test(key) || SECRET_KEY.test(key)) throw bad('key', 'invalid_key', 'setting keys use letters, digits, dot, underscore and hyphen and must not look secret');
  return key;
}
