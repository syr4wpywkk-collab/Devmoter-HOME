import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

export const Settings = z.object({
  /** Prompts may be sent to remote AI providers only after the user turns this on. */
  allowExternalAi: z.boolean(),
  defaultMode: z.enum(['chat', 'ask', 'plan', 'research', 'review', 'agent', 'work']),
}).strict();
export type Settings = z.infer<typeof Settings>;

const DEFAULTS: Settings = { allowExternalAi: false, defaultMode: 'chat' };

export class SettingsStore {
  private readonly file: string | null;
  private value: Settings;

  constructor(dataDir: string | null) {
    this.file = dataDir ? join(dataDir, 'settings.json') : null;
    this.value = DEFAULTS;
    if (!this.file) return;
    try {
      this.value = Settings.parse({ ...DEFAULTS, ...JSON.parse(readFileSync(this.file, 'utf8')) });
    } catch {
      this.value = DEFAULTS;
    }
  }

  get(): Settings {
    return { ...this.value };
  }

  update(patch: Partial<Settings>): Settings {
    this.value = Settings.parse({ ...this.value, ...patch });
    if (this.file) writeFileSync(this.file, JSON.stringify(this.value, null, 2), { mode: 0o600 });
    return this.get();
  }
}
