import { defineConfig, devices } from '@playwright/test'

// Not 4173/5173: a dev server left running must never be mistaken for the build under test.
const PORT = 4199
// Inside node_modules, so neither git, ESLint nor Docker ever sees the build.
const OUT_DIR = 'node_modules/.cache/e2e'

/**
 * Browser tests of the standalone build: no backend, no login, one localStorage per test.
 *
 * Files are named `*.e2e.ts` so Vitest, which collects `*.test.*` and `*.spec.*`,
 * leaves them alone.
 */
export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.e2e.ts',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : 'list',
  use: {
    // Fail on the missing element, not on the 30 s test timeout.
    actionTimeout: 5_000,
    baseURL: `http://localhost:${PORT}`,
    trace: process.env.CI ? 'on-first-retry' : 'retain-on-failure',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } } },
  ],
  webServer: {
    command: `npx vite build --outDir ${OUT_DIR} --emptyOutDir && npx vite preview --outDir ${OUT_DIR} --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}`,
    env: { VITE_STANDALONE: 'true', VITE_DEMO: '', VITE_BASE_PATH: '' },
    // Always rebuild: a reused server would test the code of an earlier run.
    reuseExistingServer: false,
    timeout: 120_000,
  },
})
