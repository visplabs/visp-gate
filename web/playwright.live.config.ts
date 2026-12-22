import { defineConfig } from '@playwright/test';

// scripts/replica-smoke.sh owns the gateway and the disposable databases.
export default defineConfig({
  testDir: 'tests/live',
  timeout: 60000,
  use: {
    baseURL: 'http://127.0.0.1:18190',
    viewport: { width: 1440, height: 1000 },
    launchOptions: { executablePath: process.env.PW_CHROMIUM_PATH },
  },
});
