// Canonical module-integration reports for DevMoter BASE.
//
// These are metadata-only representations of packages/contracts v1. The
// validators in packages/contracts remain the reference implementation; keeping
// the constructors small and dependency-free preserves BASE's independent
// runtime toolchain. Tests compare the emitted shapes with the shared
// reference validators.

import type { EngineHealth, EngineName } from '../engines/types.ts';
import type { DefenseGate } from '../security/defense.ts';

export const BASE_MODULE_ID = 'base';
export const BASE_MODULE_VERSION = '0.1.0';
export const INTEGRATION_SCHEMA_VERSION = 1;

export interface IntegrationDatabase {
  name: string;
  engine: EngineName;
  adapter: { health(): Promise<EngineHealth> };
}

export interface IntegrationDataStore {
  schemaVersion(): number;
}

export interface IntegrationReportOptions {
  databases: readonly IntegrationDatabase[];
  dataStore?: IntegrationDataStore | undefined;
  apiKeysConfigured: boolean;
  strictSecurity?: boolean;
  defense?: DefenseGate | undefined;
  now?: () => Date;
}

const time = (now: (() => Date) | undefined): string => (now?.() ?? new Date()).toISOString();
const identity = () => ({ id: BASE_MODULE_ID, version: BASE_MODULE_VERSION });

/** Process liveness only. Dependency and engine state belongs to readiness. */
export function integrationHealthReport(now?: () => Date): Record<string, unknown> {
  return {
    schemaVersion: INTEGRATION_SCHEMA_VERSION,
    module: identity(),
    status: 'pass',
    checkedAt: time(now),
  };
}

interface ReadinessCheck {
  id: string;
  status: 'pass' | 'fail' | 'skipped';
  required: boolean;
  dependency?: string;
  detail?: string;
}

/** Readiness aggregates facts without exposing database names, file paths or engine errors. */
export async function integrationReadinessReport(options: IntegrationReportOptions): Promise<{ report: Record<string, unknown>; ready: boolean }> {
  const checks: ReadinessCheck[] = [];
  const health = await Promise.all(options.databases.map((database) => database.adapter.health()));
  const failed = health.filter((check) => check.status !== 'ok').length;
  const databaseDetail = options.databases.length === 0
    ? 'no database engines are configured'
    : failed === 0
      ? `${options.databases.length} configured database engine(s) answer`
      : `${failed} of ${options.databases.length} configured database engine(s) are unavailable`;
  checks.push({ id: 'database-engines', status: failed === 0 ? 'pass' : 'fail', required: options.databases.length > 0, detail: databaseDetail });

  if (options.dataStore === undefined) {
    checks.push({ id: 'shared-data-store', status: 'skipped', required: false, detail: 'the shared data store is not configured' });
  } else {
    try {
      const version = options.dataStore.schemaVersion();
      checks.push({ id: 'shared-data-store', status: version === 1 ? 'pass' : 'fail', required: true, detail: `schema version ${version}` });
    } catch {
      checks.push({ id: 'shared-data-store', status: 'fail', required: true, detail: 'the shared data store cannot be read' });
    }
  }


  if (options.strictSecurity) checks.push({ id: "api-keys", status: options.apiKeysConfigured ? "pass" : "fail", required: true });
  if (options.defense === undefined) {
    checks.push({ id: 'security-agent', status: options.strictSecurity ? 'fail' : 'skipped', required: options.strictSecurity === true, dependency: 'security-agent', detail: 'the countermeasure gate is not configured' });
  } else {
    const probe = await options.defense.ping();
    checks.push({ id: 'security-agent', status: probe.available ? 'pass' : 'fail', required: options.strictSecurity === true, dependency: 'security-agent', detail: probe.detail });
  }

  const ready = !checks.some((check) => check.required && check.status === 'fail');
  return {
    ready,
    report: {
      schemaVersion: INTEGRATION_SCHEMA_VERSION,
      module: identity(),
      status: ready ? 'ready' : 'not-ready',
      checkedAt: time(options.now),
      checks,
    },
  };
}

const DEFERRED = 'implemented only as a BASE-local foundation; the cross-product contract is deferred in integration contract v1';

/** Runtime capability discovery. Deferred or contractless capabilities never advertise callable endpoints. */
export function integrationCapabilitiesReport(options: IntegrationReportOptions): Record<string, unknown> {
  const sqlEngines = new Set(['postgresql', 'sqlite', 'duckdb']);
  const hasSql = options.databases.some((database) => sqlEngines.has(database.engine));
  const hasKeyValue = options.databases.some((database) => database.engine === 'valkey');
  const auth = { scheme: 'module-session' };
  const restEndpoints = options.apiKeysConfigured
    ? [
        { path: '/v1/databases', methods: ['GET'], apiVersion: 1, auth },
        { path: '/v1/databases/:name/query', methods: ['POST'], apiVersion: 1, auth },
        { path: '/v1/databases/:name/command', methods: ['POST'], apiVersion: 1, auth },
      ]
    : undefined;

  return {
    schemaVersion: INTEGRATION_SCHEMA_VERSION,
    module: identity(),
    generatedAt: time(options.now),
    capabilities: [
      {
        id: 'rest-api',
        status: 'available',
        version: BASE_MODULE_VERSION,
        ...(restEndpoints ? { endpoints: restEndpoints } : {}),
        detail: options.apiKeysConfigured ? 'legacy loopback REST API with BASE API-key authentication' : 'legacy loopback REST API; configure API keys on machines with untrusted local users',
      },
      { id: 'database.sql-query', status: hasSql ? 'available' : 'unavailable', detail: hasSql ? 'available through the legacy REST API' : 'no SQL database is configured' },
      { id: 'database.keyvalue-command', status: hasKeyValue ? 'available' : 'unavailable', detail: hasKeyValue ? 'available through the legacy REST API' : 'no Valkey database is configured' },
      { id: 'audit-log', status: 'available', detail: 'tamper-evident local operation audit log' },
      { id: 'backup-restore', status: options.dataStore ? 'available' : 'unavailable', detail: options.dataStore ? 'local owner-operated backup, verification and restore CLI' : 'the shared data store is not configured' },
      { id: 'shared-data-store', status: 'not-integrated', detail: DEFERRED },
      { id: 'project-references', status: 'not-integrated', detail: DEFERRED },
      { id: 'ai-session-history', status: 'not-integrated', detail: DEFERRED },
      { id: 'agent-memory', status: 'not-integrated', detail: DEFERRED },
      { id: 'user-settings', status: 'not-integrated', detail: DEFERRED },
      { id: 'knowledge-base', status: 'not-integrated', detail: DEFERRED },
      { id: 'artifact-metadata', status: 'not-integrated', detail: DEFERRED },
      { id: 'admin-ui', status: 'planned', detail: 'no BASE administration UI is implemented' },
    ],
  };
}
