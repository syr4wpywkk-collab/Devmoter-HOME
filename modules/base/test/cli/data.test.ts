import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { runDataCommand } from '../../src/cli/data.ts';
import { openDataStore } from '../../src/data/store.ts';

test('data CLI creates and verifies backups and requires confirmation before restore', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dmb-data-cli-'));
  try {
    const store = await openDataStore(path.join(dir, 'shared.sqlite'));
    const backups = path.join(dir, 'backups');
    const lines: string[] = [];
    const print = (line: string) => lines.push(line);

    assert.equal(await runDataCommand(['backup', 'create'], store, backups, undefined, print), 0);
    const backupDir = lines[1];
    assert.ok(backupDir?.startsWith(backups));
    assert.match(lines[0] ?? '', /^Created backup /);

    lines.length = 0;
    assert.equal(await runDataCommand(['backup', 'verify', backupDir ?? ''], store, backups, undefined, print), 0);
    assert.match(lines[0] ?? '', /is valid/);

    lines.length = 0;
    assert.equal(await runDataCommand(['restore', backupDir ?? ''], store, backups, undefined, print), 2, 'restore without --confirm is only usage');
    lines.length = 0;
    assert.equal(await runDataCommand(['restore', backupDir ?? '', '--confirm'], store, backups, undefined, print), 0);
    assert.match(lines[0] ?? '', /^Restored backup /);
    assert.equal(await runDataCommand(['unexpected'], store, backups, undefined, print), 2);
    store.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
