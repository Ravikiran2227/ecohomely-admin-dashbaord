/**
 * Prisma configuration.
 *
 * The connection URL lives here, not in schema.prisma — Prisma 7 moved it so a
 * schema can be committed without carrying a database location with it.
 *
 * It is read from the environment. Locally that is .env.local, written by
 * scripts/local-postgres.mjs and gitignored. In Cloud Run it is a Secret
 * Manager reference. Neither ever appears in a committed file.
 */
import 'dotenv/config';
import { defineConfig } from 'prisma/config';

export default defineConfig({
  schema: 'prisma/schema.prisma',
  datasource: {
    url: process.env.DATABASE_URL ?? '',
  },
});
