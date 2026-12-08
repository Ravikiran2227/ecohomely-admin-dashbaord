import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import { resolveEnv } from './config/resolveEnv.js'

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  // `APP_ENV` is read here, in Node, because Vite only inlines `import.meta.env.VITE_*`
  // into the bundle. The resolved block is stamped in through `define`, which is what
  // `src/config/env.js` reads. Unset means production.
  //
  // `loadEnv` with an empty prefix reads `.env`, `.env.local` and `.env.[mode]`.
  // `--mode dev` is the explicit development command used by npm run dev:dev and
  // npm run build:dev, so it must win over a stale APP_ENV=prod in .env. Conversely,
  // Vite's ordinary development/production modes are always production here. This
  // makes both paths deterministic and prevents a hidden machine-level dotenv value
  // from changing where a dashboard build sends data.
  // Nothing from this object reaches the bundle; only the resolved environment is read.
  const fileEnv = loadEnv(mode, process.cwd(), '')
  const appEnv = mode === 'dev'
    ? 'dev'
    : (mode === 'development' || mode === 'production' || mode === 'prod')
      ? 'prod'
      : fileEnv.APP_ENV
  const { name, config } = resolveEnv({ appEnv, mode })

  return {
    plugins: [react()],
    define: {
      __APP_ENV__: JSON.stringify(name),
      __APP_ENV_CONFIG__: JSON.stringify(config),
    },
  }
})
