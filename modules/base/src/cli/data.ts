// Backup and recovery operations for the shared data store.
//
//   npm run data -- backup create
//   npm run data -- backup verify <backup-directory>
//   npm run data -- restore <backup-directory> --confirm
//
// Restore replaces the live store file. It is deliberately a local CLI operation,
// not an API operation, and requires --confirm because a mistaken restore can
// discard newer shared data.

import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createAuditLog, type AuditLog } from '../audit/log.ts';
import { ConfigError, loadConfig } from '../config.ts';
import { DataStoreError, openDataStore, restoreDataBackup, verifyDataBackup, type BaseDataStore } from '../data/store.ts';

const USAGE = 'usage: npm run data -- backup create | backup verify <backup-directory> | restore <backup-directory> --confirm';

export async function runDataCommand(args: readonly string[], store: BaseDataStore, backupDir: string, audit: AuditLog | undefined, print: (line: string) => void): Promise<number> {
  const [command, argument, confirm, ...extra] = args;
  if (extra.length > 0) {
    print(USAGE);
    return 2;
  }
  if (command === 'backup' && argument === 'create' && confirm === undefined) {
    const backup = await store.createBackup(backupDir);
    await audit?.record({ event: 'data.backup.created', operation: 'DATA_BACKUP' });
    print(`Created backup ${backup.id}`);
    print(backup.path);
    return 0;
  }
  if (command === 'backup' && argument === 'verify' && confirm !== undefined) {
    const checked = await verifyDataBackup(path.resolve(confirm));
    print(`Backup ${checked.id} is valid (schema ${checked.schemaVersion}, ${checked.bytes} bytes, sha256 ${checked.sha256}).`);
    return 0;
  }
  if (command === 'restore' && argument !== undefined && confirm === '--confirm') {
    const restored = await restoreDataBackup(store, path.resolve(argument));
    await audit?.record({ event: 'data.restored', operation: 'DATA_RESTORE' });
    print(`Restored backup ${restored.id} (schema ${restored.schemaVersion}).`);
    return 0;
  }
  print(USAGE);
  return 2;
}

async function main(): Promise<void> {
  const print = (line: string) => process.stdout.write(`${line}\n`);
  let store: BaseDataStore | undefined;
  try {
    const config = await loadConfig(path.resolve(process.env.DEVMOTER_BASE_CONFIG ?? 'devmoter-base.config.json'));
    if (!config.data) throw new ConfigError('the configuration has no "data": { "file": ..., "backupDir": ... } setting');
    store = await openDataStore(config.data.file);
    const audit = config.audit ? createAuditLog(config.audit.file) : undefined;
    process.exitCode = await runDataCommand(process.argv.slice(2), store, config.data.backupDir, audit, print);
  } catch (error) {
    if (!(error instanceof ConfigError) && !(error instanceof DataStoreError)) throw error;
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  } finally {
    store?.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
