import { defineConfig, devices } from '@playwright/test';

const port = Number(process.env.PORT ?? 8310);

export default defineConfig({
  testDir: './tests/e2e',
  // Headcount sets HEADCOUNT_TRACERS; the journey spec declares one test per tracer (see
  // tests/e2e/headcount.mjs). No repeatEach: Playwright starts a new worker and browser for
  // every repeatEach index, which made each tracer pay a Node start and a Chromium launch.
  workers: Number(process.env.HEADCOUNT_WORKERS ?? (process.env.CI ? 2 : 4)),
  fullyParallel: true,
  retries: 0,
  reporter: process.env.HEADCOUNT_RUN ? 'dot' : 'list',
  timeout: 60_000,
  expect: { timeout: 15_000 },
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    trace: 'off',
    ...devices['Desktop Chrome'],
  },
  webServer: {
    command: 'node server.mjs',
    url: `http://127.0.0.1:${port}/health`,
    reuseExistingServer: !process.env.CI && !process.env.HEADCOUNT_RUN,
    timeout: 30_000,
  },
});
