/**
 * Start a real PostgreSQL on this machine, with no Docker and no cloud.
 *
 *   node scripts/local-postgres.mjs start
 *   node scripts/local-postgres.mjs stop
 *
 * Why not Docker: Docker Desktop is not always running, and CI would need it
 * too. `embedded-postgres` downloads an actual Postgres binary and runs it in
 * a folder — same engine, no daemon, works identically on a laptop and in CI.
 *
 * This is a DEVELOPMENT database. It holds synthetic data only (plan.md §6:
 * "production extracts are never used in tests or local development").
 */

import EmbeddedPostgres from 'embedded-postgres';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const DATA_DIR = join(process.cwd(), '.pgdata');
const PORT = Number(process.env.PG_PORT ?? 55432);
const USER = 'eco';
const PASSWORD = 'eco-local-dev';
const DATABASE = 'ecohomely';

// Not a secret: it is a local-only database on a non-standard port, bound to
// loopback, holding synthetic data. Writing it to a file keeps it out of shell
// history, and .pgdata plus .env.local are gitignored.
const URL = `postgresql://${USER}:${PASSWORD}@localhost:${PORT}/${DATABASE}`;

const command = process.argv[2] ?? 'start';

const pg = new EmbeddedPostgres({
  databaseDir: DATA_DIR,
  user: USER,
  password: PASSWORD,
  port: PORT,
  persistent: true,
});

if (command === 'start') {
  const fresh = !existsSync(DATA_DIR);
  if (fresh) {
    mkdirSync(DATA_DIR, { recursive: true });
    console.log('initialising a new cluster (first run takes a moment)...');
    await pg.initialise();
  }

  await pg.start();

  if (fresh) {
    await pg.createDatabase(DATABASE);
  }

  writeFileSync('.env.local', `DATABASE_URL=${URL}\n`, 'utf8');

  console.log('');
  console.log('PostgreSQL is running.');
  console.log(`  port     ${PORT}`);
  console.log(`  database ${DATABASE}`);
  console.log('  DATABASE_URL written to .env.local (gitignored)');
  console.log('');
  console.log('Next:  npx prisma migrate dev --name init');
  console.log('Stop:  node scripts/local-postgres.mjs stop');

  // Keep the process alive; Ctrl-C stops the server cleanly.
  process.on('SIGINT', async () => {
    console.log('\nstopping...');
    await pg.stop();
    process.exit(0);
  });
} else if (command === 'stop') {
  await pg.stop();
  console.log('stopped');
} else {
  console.error('Usage: node scripts/local-postgres.mjs [start|stop]');
  process.exit(1);
}
