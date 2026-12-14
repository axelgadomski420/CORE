import pg from 'pg';
import { loadWorkerEnv, workerIntegrationStatuses } from './config.js';
import { processOne, recoverExpiredLeases } from './jobs.js';
import { enqueueDueWatches } from './watch.js';

let env;
try {
  env = loadWorkerEnv();
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
}
const db = new pg.Pool({ connectionString: env.DATABASE_URL, max: 5 });

let stopping = false;
process.on('SIGINT', () => (stopping = true));
process.on('SIGTERM', () => (stopping = true));

console.log(`RADAR worker started (${env.GIT_SHA}; Phase 3 NEXUS queue: mission.run + foundation jobs)`);
for (const s of workerIntegrationStatuses(env)) {
  console.log(`integration ${s.name}: ${s.status}`);
}
await recoverExpiredLeases(db);
let lastWatchSweep = 0;
while (!stopping) {
  let worked = false;
  try {
    worked = await processOne(db);
    // RADAR WATCH (Stage 5): sweep due monitors at most once a minute.
    if (Date.now() - lastWatchSweep > 60_000) {
      lastWatchSweep = Date.now();
      await enqueueDueWatches(db);
    }
  } catch (e) {
    console.error('worker loop error:', e instanceof Error ? e.message : e);
  }
  if (!worked) await new Promise((r) => setTimeout(r, env.WORKER_POLL_MS));
}
await db.end();
console.log('RADAR worker stopped');
