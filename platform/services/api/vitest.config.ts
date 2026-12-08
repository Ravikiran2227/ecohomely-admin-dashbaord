import { defineConfig } from 'vitest/config'

// Keep Vitest from walking up into the dashboard app and loading its
// vite.config.js (which imports packages that are not installed here).
export default defineConfig({
  test: {
    include: ['src/**/*.{test,spec}.ts'],
    environment: 'node',
  },
})
