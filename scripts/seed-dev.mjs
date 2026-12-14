#!/usr/bin/env node
/**
 * DEV SEED — development only, never run against production.
 * Creates one clearly-labelled local development account through the public
 * API (no direct DB writes, no fake product data):
 *   email:    dev@radar.local
 *   password: dev-password-radar (local only)
 * System seed data (roles, permissions, provider registry) lives in the
 * migrations themselves, as allowed by RADAR_DATABASE.md §8.
 */
const base = process.env.RADAR_API_URL ?? 'http://localhost:4000';
const res = await fetch(`${base}/v1/auth/register`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    email: 'dev@radar.local',
    password: 'dev-password-radar',
    display_name: 'RADAR Dev (local seed)',
    locale: 'pl',
  }),
});
if (res.status === 201) {
  console.log('dev seed created: dev@radar.local / dev-password-radar (LOCAL ONLY)');
} else if (res.status === 409) {
  console.log('dev seed already exists: dev@radar.local');
} else {
  console.error(`seed failed: HTTP ${res.status}`, await res.text());
  process.exit(1);
}
