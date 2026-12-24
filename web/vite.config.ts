import { defineConfig } from 'vite'
import solid from '@solidjs/vite-plugin'

// The Go server embeds the build output (go:embed). The dev proxy gives the client and the API one
// origin and sends the identity header that the auth proxy sends in production.
export default defineConfig({
  plugins: [solid()],
  build: {
    outDir: '../internal/server/webdist',
    emptyOutDir: true,
    manifest: 'asset-manifest.json',
  },
  server: {
    proxy: {
      '/api': {
        target: 'http://localhost:9123',
        changeOrigin: true,
        configure: (proxy) => {
          proxy.on('proxyReq', (proxyReq) => proxyReq.setHeader('X-Forwarded-User', 'dev'))
        },
      },
    },
  },
})
