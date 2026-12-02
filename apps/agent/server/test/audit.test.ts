import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AuditLog, canonicalize } from '../src/audit.ts';
import { MockEngine } from '../src/engines/mock.ts';
import { createApp } from '../src/http.ts';
import { MODES } from '../src/policy/modes.ts';
import { UnconfiguredSecurityAgent, type SecurityAuthorizer } from '../src/policy/security.ts';
import { RunSupervisor } from '../src/runs.ts';
import { SettingsStore } from '../src/settings.ts';

const allowAll: SecurityAuthorizer = {
  status: async () => ({ configured: true, available: true, detail: null }),
  authorize: async () => ({ allow: true, reason: 'test', source: 'security-agent' }),
};

function tmpDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function readLines(dir: string): string[] {
  return readFileSync(join(dir, 'audit.jsonl'), 'utf8').split('\n').filter((l) => l.length > 0);
}

describe('canonicalize (RFC 8785 subset)', () => {
  it('sorts keys and handles nesting', () => {
    expect(canonicalize({ b: 1, a: { d: [true, null, 'x'], c: 2 } })).toBe('{"a":{"c":2,"d":[true,null,"x"]},"b":1}');
  });
  it('rejects non-finite numbers', () => {
    expect(() => canonicalize({ n: Number.NaN })).toThrow();
  });
});

describe('AuditLog tamper evidence', () => {
  it('chains entries with hash + signature and verifies clean', () => {
    const dir = tmpDir('dm-audit-chain-');
    const audit = new AuditLog(dir);
    audit.record({ kind: 'run.start', runId: 'r1' });
    audit.record({ kind: 'approval.respond', runId: 'r1', decision: 'allow', reason: 'once' });
    audit.record({ kind: 'run.end', runId: 'r1', reason: 'completed' });
    const lines = readLines(dir).map((l) => JSON.parse(l));
    expect(lines).toHaveLength(3);
    for (const line of lines) {
      expect(line.hash).toMatch(/^[0-9a-f]{64}$/);
      expect(typeof line.sig).toBe('string');
      expect(line.sig.length).toBeGreaterThan(0);
      expect(line.persisted).toBeUndefined();
    }
    expect(lines[0].prev).toBe('0'.repeat(64));
    expect(lines[1].prev).toBe(lines[0].hash);
    expect(lines[2].prev).toBe(lines[1].hash);
    expect(audit.recent.every((e) => e.persisted)).toBe(true);
    expect(audit.verifyFile()).toEqual({ ok: true, checked: 3 });
    expect(audit.getPublicKeyPem()).toContain('BEGIN PUBLIC KEY');
  });

  it('continues the chain across restarts', () => {
    const dir = tmpDir('dm-audit-restart-');
    const first = new AuditLog(dir);
    first.record({ kind: 'run.start', runId: 'r1' });
    const second = new AuditLog(dir);
    expect(second.isAvailable()).toBe(true);
    second.record({ kind: 'run.end', runId: 'r1' });
    const lines = readLines(dir).map((l) => JSON.parse(l));
    expect(lines[1].prev).toBe(lines[0].hash);
    expect(second.verifyFile()).toEqual({ ok: true, checked: 2 });
  });

  it('detects an edited entry', () => {
    const dir = tmpDir('dm-audit-edit-');
    const audit = new AuditLog(dir);
    audit.record({ kind: 'run.start', runId: 'r1' });
    audit.record({ kind: 'settings.update', reason: 'allowExternalAi' });
    const lines = readLines(dir);
    const tampered = JSON.parse(lines[0]);
    tampered.reason = 'tampered';
    writeFileSync(join(dir, 'audit.jsonl'), [JSON.stringify(tampered), lines[1]].join('\n') + '\n');
    const result = new AuditLog(dir).verifyFile();
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/hash mismatch/);
  });

  it('detects a deleted entry', () => {
    const dir = tmpDir('dm-audit-delete-');
    const audit = new AuditLog(dir);
    audit.record({ kind: 'run.start', runId: 'r1' });
    audit.record({ kind: 'run.end', runId: 'r1', reason: 'completed' });
    const lines = readLines(dir);
    writeFileSync(join(dir, 'audit.jsonl'), lines[1] + '\n');
    const result = new AuditLog(dir).verifyFile();
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/genesis prev|prev does not match/);
  });

  it('detects reordered entries', () => {
    const dir = tmpDir('dm-audit-reorder-');
    const audit = new AuditLog(dir);
    audit.record({ kind: 'run.start', runId: 'r1' });
    audit.record({ kind: 'run.end', runId: 'r1', reason: 'completed' });
    const lines = readLines(dir);
    writeFileSync(join(dir, 'audit.jsonl'), [lines[1], lines[0]].join('\n') + '\n');
    const result = new AuditLog(dir).verifyFile();
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/prev does not match/);
  });

  it('anchors pre-existing unsigned (legacy) history', () => {
    const dir = tmpDir('dm-audit-legacy-');
    writeFileSync(join(dir, 'audit.jsonl'), '{"at":1700000000000,"kind":"run.start","runId":"old"}\n{"at":1700000001000,"kind":"run.end","runId":"old"}\n');
    const audit = new AuditLog(dir);
    expect(audit.isAvailable()).toBe(true);
    audit.record({ kind: 'run.start', runId: 'r1' });
    expect(audit.verifyFile()).toEqual({ ok: true, checked: 1 });
    // Editing the legacy history breaks the genesis anchor.
    const lines = readLines(dir);
    const legacy = JSON.parse(lines[0]);
    legacy.runId = 'forged';
    writeFileSync(join(dir, 'audit.jsonl'), [JSON.stringify(legacy), lines[1], lines[2]].join('\n') + '\n');
    const result = new AuditLog(dir).verifyFile();
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/genesis prev/);
  });

  it('works in memory when there is no data dir', () => {
    const audit = new AuditLog(null);
    audit.record({ kind: 'run.start', runId: 'r1' });
    audit.record({ kind: 'run.end', runId: 'r1' });
    expect(audit.isAvailable()).toBe(true);
    expect(audit.verifyFile()).toEqual({ ok: true, checked: 2 });
  });
});

describe('AuditLog failure surfacing and fail-closed gating', () => {
  it('surfaces a write failure instead of swallowing it', () => {
    const dir = tmpDir('dm-audit-fail-');
    const audit = new AuditLog(dir);
    audit.record({ kind: 'run.start', runId: 'r1' });
    expect(audit.isAvailable()).toBe(true);
    // Break the log mid-run: replace the file with a directory.
    renameSync(join(dir, 'audit.jsonl'), join(dir, 'audit.jsonl.bak'));
    mkdirSync(join(dir, 'audit.jsonl'));
    try {
      audit.record({ kind: 'run.end', runId: 'r1' });
      expect(audit.isAvailable()).toBe(false);
      expect(audit.lastError).toBeInstanceOf(Error);
      expect(audit.recent.at(-1)?.persisted).toBe(false);
      // Sticky: later records stay unpersisted, never silently "recovered".
      audit.record({ kind: 'run.start', runId: 'r2' });
      expect(audit.recent.at(-1)?.persisted).toBe(false);
      expect(audit.verifyFile().ok).toBe(false);
    } finally {
      rmSync(join(dir, 'audit.jsonl'), { recursive: true, force: true });
    }
  });

  it('is unavailable when the signing key is corrupt', () => {
    const dir = tmpDir('dm-audit-badkey-');
    const audit = new AuditLog(dir);
    expect(audit.isAvailable()).toBe(true);
    writeFileSync(join(dir, 'audit-signing-key.pem'), 'not a key');
    const reopened = new AuditLog(dir);
    expect(reopened.isAvailable()).toBe(false);
    expect(reopened.lastError).toBeInstanceOf(Error);
    reopened.record({ kind: 'run.start', runId: 'r1' });
    expect(reopened.recent[0].persisted).toBe(false);
  });

  it('blocks run starts while the audit is unavailable', async () => {
    const dir = tmpDir('dm-audit-gate-run-');
    mkdirSync(join(dir, 'audit.jsonl')); // appends fail from the start
    const audit = new AuditLog(dir);
    expect(audit.isAvailable()).toBe(false);
    const engine = new MockEngine();
    const runs = new RunSupervisor(engine, allowAll, audit, async () => {});
    const session = await engine.createSession();
    await expect(runs.start({ sessionId: session.id, input: 'hi' }, MODES.chat)).rejects.toMatchObject({ code: 'audit_unavailable', status: 503 });
    await runs.shutdown();
  });

  it('blocks settings updates while the audit is unavailable', async () => {
    const dir = tmpDir('dm-audit-gate-settings-');
    mkdirSync(join(dir, 'audit.jsonl'));
    const audit = new AuditLog(dir);
    expect(audit.isAvailable()).toBe(false);
    const engine = new MockEngine();
    const token = 'test-token-abcdefghijklmnopqrstuvwxyz012345';
    const allowedHosts: string[] = [];
    const server = createApp({
      engine, security: allowAll, audit,
      runs: new RunSupervisor(engine, allowAll, audit, async () => {}),
      settings: new SettingsStore(dir), accessToken: token, allowedHosts, staticDir: null,
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const port = (server.address() as import('node:net').AddressInfo).port;
      allowedHosts.push(`127.0.0.1:${port}`);
      const res = await fetch(`http://127.0.0.1:${port}/api/settings`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Host: `127.0.0.1:${port}` },
        body: JSON.stringify({ allowExternalAi: true }),
      });
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ error: { code: 'audit_unavailable' } });
    } finally {
      server.close();
    }
  });
});
