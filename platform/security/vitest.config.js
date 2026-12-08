import { defineConfig } from 'vitest/config'

// Keep Vitest from walking up into the dashboard app and loading its
// vite/postcss config (tailwind packages are not installed here).
export default defineConfig({
  css: {
    postcss: {
      plugins: [],
    },
  },
  test: {
    include: ['tests/**/*.{test,spec}.{js,ts}'],
    environment: 'node',
  },
})
