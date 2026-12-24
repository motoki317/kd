import { defineConfig } from 'vitest/config'
import solid from '@solidjs/vite-plugin'

// Separate from vite.config.ts so that tests do not load the dev proxy.
export default defineConfig({
  plugins: [solid()],
  test: {
    environment: 'jsdom',
    globals: true,
  },
})
