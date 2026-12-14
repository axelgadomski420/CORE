import { buildApp } from './app.js';
import { loadEnv, optionalIntegrationStatuses } from './config.js';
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
console.log(`RADAR API v${env.APP_VERSION} (${env.GIT_SHA}) listening on ${env.HOST}:${env.PORT}`);
// Stage 9: optional integrations are reported, not required — an absent key
// means the adapter stays `unconfigured`, never a boot failure.
for (const s of optionalIntegrationStatuses(env)) {
  console.log(`integration ${s.name}: ${s.status}`);
}
