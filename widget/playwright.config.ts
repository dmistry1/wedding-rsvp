import { defineConfig, devices } from '@playwright/test';
import { TEST_DB_URL } from './e2e/db';

// E2E tests run the dev page against a throwaway local DB (.localdb-test),
// reset before every run. Requires: brew install postgresql@17
export default defineConfig({
  testDir: 'e2e',
  fullyParallel: false,
  workers: 1, // tests share one database
  globalSetup: './e2e/global-setup.ts',
  use: { baseURL: 'http://localhost:5179', trace: 'retain-on-failure' },
  webServer: {
    command: 'npx vite --port 5179 --strictPort --bypass-lock',
    url: 'http://localhost:5179',
    env: { LOCAL_DB_URL: TEST_DB_URL, LOCAL_API_LATENCY: '50' },
    reuseExistingServer: false,
  },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'] }, testIgnore: /mobile\.spec/ },
    { name: 'mobile', use: { ...devices['Pixel 7'] }, testMatch: /mobile\.spec/ },
  ],
});
