import { defineConfig, loadEnv } from 'vite'

// Dev proxy (optional, avoids CORS and tunnel cookie issues):
//   VITE_API_BASE_URL=            (empty: the app calls its own origin)
//   BACKEND_URL=http://127.0.0.1:8000 npm run dev
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const target = process.env.BACKEND_URL || env.BACKEND_URL || 'http://127.0.0.1:8000'
  const proxy = { target, changeOrigin: true }
  return {
    server: { port: 5173, proxy: { '/api': proxy, '/docs': proxy, '/openapi.json': proxy } },
  }
})
