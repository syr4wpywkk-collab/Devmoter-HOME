import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  testMatch: 'session-switch.spec.ts',
  use: { baseURL: 'http://127.0.0.1:5180', browserName: 'chromium' },
  webServer: {
    command: 'npm run dev:web -- --host 127.0.0.1 --port 5180 --strictPort',
    url: 'http://127.0.0.1:5180',
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
