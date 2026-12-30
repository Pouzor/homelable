import fs from 'fs'
import path from 'path'
import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { demoPage } from './vite.demo'

const appVersion = fs.readFileSync(path.resolve(__dirname, '../VERSION'), 'utf-8').trim()

// Serve Homelable under a subpath (`VITE_BASE_PATH=/homelab/`) instead of the root of
// an origin. Defaults to '/', where the built output is byte-for-byte what it was
// before this knob existed. Mirrors `normalizeBasePath` in src/utils/basePath.ts —
// duplicated rather than imported because that module reads `import.meta.env`, which
// does not exist while this config is being evaluated by Node.
const rawBase = (process.env.VITE_BASE_PATH ?? '').trim()
const base = !rawBase || rawBase === '/' ? '/' : `/${rawBase}/`.replace(/\/{2,}/g, '/')

// The backend behind /api and /ws. Overridden by the browser tests, which must never
// reach the one a developer keeps on :8000.
const apiTarget = process.env.API_PROXY_TARGET || 'http://localhost:8000'

export default defineConfig({
  base,
  define: {
    __APP_VERSION__: JSON.stringify(appVersion),
  },
  plugins: [react(), tailwindcss(), ...(process.env.VITE_DEMO === 'true' ? [demoPage()] : [])],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      // Every source file, not only those a test imports: otherwise an untested
      // module silently leaves the total.
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['src/components/ui/**', 'src/test/**', 'src/**/__tests__/**', 'src/**/*.d.ts'],
    },
  },
  server: {
    // Keyed off the base so `npm run dev` keeps working when one is set: the app then
    // calls /<base>/api/v1, and the prefix is stripped before hitting uvicorn.
    proxy: {
      [`${base}api`]: {
        target: apiTarget,
        changeOrigin: true,
        ws: true,
        rewrite: (p: string) => p.replace(base, '/'),
      },
      [`${base}ws`]: {
        target: apiTarget.replace(/^http/, 'ws'),
        ws: true,
        rewrite: (p: string) => p.replace(base, '/'),
      },
    },
  },
})
