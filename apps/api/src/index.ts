import { buildApp } from './app.js';
import { loadEnv } from './config.js';
import { createPool } from './db/pool.js';
import { runMigrations } from './db/migrate.js';

const env = loadEnv();
const db = createPool(env.DATABASE_URL);
const result = await runMigrations(db);
if (result.applied.length > 0) {
  console.log(`migrations applied: ${result.applied.join(', ')}`);
}
const app = buildApp(db, env);
await app.listen({ port: env.PORT, host: env.HOST });
console.log(`RADAR API listening on ${env.HOST}:${env.PORT}`);
