import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Minimal Vite config: just enables React (JSX + fast refresh).
// Vite serves the app on http://localhost:5173 by default during `npm run dev`.
export default defineConfig({
  plugins: [react()],
  server: {
    fs: {
      // Our token "source of truth" lives in ../contracts (OUTSIDE this
      // frontend/ Vite root). By default Vite
      // refuses to serve files above the project root for safety, so an import
      // of ../../contracts/tokens.js would 403. Allowing '..' lets the dev
      // server read that sibling folder. (Production `vite build` bundles the
      // import at build time, so this only matters for `npm run dev`.)
      allow: ['..'],
    },
    // MODULE 6a (refinement): proxy /api/* to the backend. The browser now calls
    // the FRONTEND origin (e.g. /api/prices on :5173) and Vite forwards it to the
    // backend on :8000. WHY: (1) the request is same-origin from the browser's
    // view, so there's no CORS in dev; (2) no hardcoded backend URL in the app
    // code — it just calls a relative path; (3) this mirrors how a production
    // reverse proxy (nginx/etc.) fronts an API, so the frontend code is identical
    // in dev and prod. changeOrigin rewrites the Host header to the target.
    proxy: {
      '/api': { target: 'http://localhost:8000', changeOrigin: true },
    },
  },
})
