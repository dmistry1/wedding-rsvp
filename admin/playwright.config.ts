import { defineConfig, devices } from '@playwright/test';
import { TEST_DB_URL } from './e2e/db';

export default defineConfig({
  testDir: 'e2e',
  workers: 1,
  fullyParallel: false,
  globalSetup: './e2e/global-setup.ts',
  use: { baseURL: 'http://localhost:5180', trace: 'retain-on-failure', ...devices['Desktop Chrome'], viewport: { width: 1280, height: 900 } },
  webServer: {
    command: 'npx vite --port 5180 --strictPort',
    url: 'http://localhost:5180',
    env: { LOCAL_DB_URL: TEST_DB_URL, LOCAL_POSTGREST_PORT: '54326' },
    reuseExistingServer: false,
  },
});
