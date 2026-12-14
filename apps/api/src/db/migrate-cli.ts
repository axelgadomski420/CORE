import { loadEnv } from '../config.js';
import { createPool } from './pool.js';
import { migrationStatus, runMigrations } from './migrate.js';

const env = loadEnv();
const db = createPool(env.DATABASE_URL);
try {
  const mode = process.argv[2] ?? 'apply';
  if (mode === 'status') {
    for (const row of await migrationStatus(db)) {
      console.log(`${row.applied ? 'applied' : 'pending'}  ${row.file}`);
    }
  } else {
    const result = await runMigrations(db);
    console.log(`applied: ${result.applied.join(', ') || '(none)'}`);
    console.log(`skipped: ${result.skipped.join(', ') || '(none)'}`);
    const ext = await db.query<{ extname: string }>(
      "SELECT extname FROM pg_extension WHERE extname IN ('vector','pgcrypto','citext','pg_trgm') ORDER BY extname",
    );
    console.log(`extensions: ${ext.rows.map((r) => r.extname).join(', ')}`);
  }
} finally {
  await db.end();
}
