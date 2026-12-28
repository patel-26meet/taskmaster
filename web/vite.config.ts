import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vitest/config'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss()],
  // `@/` is `src/`, as shadcn/ui's components import each other (tsconfig.json and tsconfig.app.json say the same). `/src` is from the
  // root of the project, which Vite resolves itself: no file URL to work out (a test that imports this config has none).
  resolve: { alias: { '@': '/src' } },
  // The board is a local tool: one bundle (about 620 kB, React, Radix and the app) served from this machine to the person at it,
  // read once and cached. Vite's 500 kB warning is about a first load over a network; splitting the bundle would add configuration
  // and no speed anyone could see. The limit is raised to 800 kB, not dropped, so that a bundle that suddenly grows (a whole icon
  // set pulled in) still warns.
  build: { chunkSizeWarningLimit: 800 },
  server: {
    port: 5173,
    strictPort: true,
    // Vite answers every origin with `Access-Control-Allow-Origin: *` unless it is told not to, proxied API answers included, so that a page
    // from any other site could read the board and what the API says. The board is only ever opened from its own origin.
    cors: false,
    proxy: {
      // The API server answers 403 to any Host that is not localhost, 127.0.0.1 or ::1, so the proxy must pass the browser's
      // own Host through (changeOrigin: false). It also streams, which GET /api/events (SSE) needs: nothing here buffers.
      // TASKMASTER_API_PORT points a preview page at a preview server; the board itself uses 4242.
      '/api': { target: `http://localhost:${process.env.TASKMASTER_API_PORT ?? '4242'}`, changeOrigin: false, ws: true },
    },
  },
  test: {
    environment: 'jsdom',
    // The guard first: no test may reach the live servers (ruling R32), see test-guard.ts.
    setupFiles: ['./test-guard.ts', './src/test/setup.ts'],
    globals: false,
    // Node 25's own localStorage hides jsdom's and warns on every read; jsdom's is the one the tests want.
    execArgv: ['--no-experimental-webstorage'],
  },
})
