import pg from 'pg';
import { z } from 'zod';
import { processOne, recoverExpiredLeases } from './jobs.js';
import { enqueueDueWatches } from './watch.js';

const envSchema = z.object({
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  WORKER_POLL_MS: z.coerce.number().int().min(100).max(60_000).default(1000),
  // Web Push (Stage 7): without VAPID keys delivery is skipped (unconfigured).
  VAPID_PUBLIC_KEY: z.string().min(16).optional(),
  VAPID_PRIVATE_KEY: z.string().min(16).optional(),
  VAPID_SUBJECT: z.string().min(3).max(256).optional(),
  // Webhooks (Stage 8): decrypts per-webhook signing secrets at delivery
  // time. Without it, deliveries fail honestly with a named error.
  ENCRYPTION_KEY_HEX: z.string().regex(/^[0-9a-fA-F]{64}$/).optional(),
});
const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid worker environment:', parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  process.exit(1);
}
const env = parsed.data;
const db = new pg.Pool({ connectionString: env.DATABASE_URL, max: 5 });

let stopping = false;
process.on('SIGINT', () => (stopping = true));
process.on('SIGTERM', () => (stopping = true));

console.log('RADAR worker started (Phase 3 NEXUS queue: mission.run + foundation jobs)');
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
