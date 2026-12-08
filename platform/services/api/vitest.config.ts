import { defineConfig } from 'vitest/config'

// Keep Vitest from walking up into the dashboard app and loading its
// vite/postcss config (tailwind packages are not installed in platform/).
export default defineConfig({
  css: {
    postcss: {
      plugins: [],
    },
  },
  test: {
    include: ['src/**/*.{test,spec}.ts'],
    environment: 'node',
  },
})
