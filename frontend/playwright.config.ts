import { existsSync } from 'node:fs'
import path from 'node:path'
import { defineConfig, devices } from '@playwright/test'
import { BACKEND_ENV, BACKEND_PORT } from './e2e/backend'

// Not 4173/5173/8000: a dev server left running must never be mistaken for the one under test.
const STANDALONE_PORT = 4199
const FULL_PORT = 4198

// Inside node_modules, so neither git, ESLint nor Docker ever sees what the tests write.
const CACHE = 'node_modules/.cache'
const BACKEND_DATA = `${CACHE}/e2e-backend`

const BACKEND_DIR = path.resolve('../backend')
const VENV_PYTHON = path.join(BACKEND_DIR, '.venv/bin/python')
const PYTHON = existsSync(VENV_PYTHON) ? VENV_PYTHON : 'python3'

const chrome = { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } }

/** Build the app and serve the result. Never reused: it would test the code of an earlier run. */
function builtApp(name: string, port: number, env: Record<string, string>) {
  const outDir = `${CACHE}/${name}`
  return {
    command: `npx vite build --outDir ${outDir} --emptyOutDir && npx vite preview --outDir ${outDir} --port ${port} --strictPort`,
    url: `http://localhost:${port}`,
    env: { VITE_DEMO: '', VITE_BASE_PATH: '', ...env },
    reuseExistingServer: false,
    timeout: 120_000,
  }
}

/**
 * Browser tests, in two projects:
 * - `standalone`: no backend, no login, one localStorage per test
 * - `full`: a real backend on an empty database, recreated on every run
 *
 * Files are named `*.e2e.ts` so Vitest, which collects `*.test.*` and `*.spec.*`,
 * leaves them alone.
 */
export default defineConfig({
  testMatch: '**/*.e2e.ts',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : 'list',
  use: {
    // Fail on the missing element, not on the 30 s test timeout.
    actionTimeout: 5_000,
    trace: process.env.CI ? 'on-first-retry' : 'retain-on-failure',
  },
  projects: [
    {
      name: 'standalone',
      testDir: './e2e/standalone',
      use: { ...chrome, baseURL: `http://localhost:${STANDALONE_PORT}` },
      webServer: builtApp('e2e-standalone', STANDALONE_PORT, { VITE_STANDALONE: 'true' }),
    },
    {
      name: 'full',
      testDir: './e2e/full',
      // One database for all of them: the inventory and the documentation are global.
      workers: 1,
      use: { ...chrome, baseURL: `http://localhost:${FULL_PORT}` },
      webServer: [
        {
          // Started from its own empty folder: from `backend/` it would read the
          // developer's .env, with their database, sync tokens and importers.
          command: `rm -rf ${BACKEND_DATA} && mkdir -p ${BACKEND_DATA} && cd ${BACKEND_DATA} && "${PYTHON}" -m uvicorn app.main:app --app-dir "${BACKEND_DIR}" --port ${BACKEND_PORT} --log-level warning`,
          url: `http://127.0.0.1:${BACKEND_PORT}/api/v1/health`,
          env: BACKEND_ENV,
          reuseExistingServer: false,
          timeout: 60_000,
        },
        builtApp('e2e-full', FULL_PORT, {
          VITE_STANDALONE: 'false',
          API_PROXY_TARGET: `http://127.0.0.1:${BACKEND_PORT}`,
        }),
      ],
    },
  ],
})
