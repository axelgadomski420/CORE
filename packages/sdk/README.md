# @radar/sdk

Typed TypeScript client for the RADAR Integration API (Stage 8).
Zero runtime dependencies — global `fetch` and WebCrypto only.
This package lives in the RADAR repository and is **not published to npm**.

Full documentation: [`docs/INTEGRATION.md`](../../docs/INTEGRATION.md)
(concepts, scopes, webhook signature format, limits, security model).

## Usage

```ts
import { RadarClient, RadarApiError } from '@radar/sdk';

const radar = new RadarClient({
  baseUrl: 'https://radar.example.com',
  apiKey: process.env.RADAR_API_KEY!, // rdr_<id>.<secret>, shown once at creation
});

// Workflow surface: create a DRAFT mission (approval/start stay with RADAR users)
const draft = await radar.createMission(
  { goal: 'Research company X and its market' },
  'idem-2026-0001', // Idempotency-Key, required
);

// Cursor pagination + async iteration over integration events
for await (const event of radar.iterateEvents({ type: 'mission.completed' })) {
  console.log(event.id, event.payload);
}

// Typed errors
try {
  await radar.getUsage();
} catch (e) {
  if (e instanceof RadarApiError && e.code === 'insufficient_scope') {
    console.error('missing scope:', e.details?.required_scope);
  }
}
```

## Verifying webhooks

```ts
import { radarWebhookHeaders, verifyRadarWebhookSignature } from '@radar/sdk';

const headers = radarWebhookHeaders(req.headers);
const ok = await verifyRadarWebhookSignature({
  secret: process.env.RADAR_WEBHOOK_SECRET!, // whsec_…, shown once at webhook creation
  rawBody, // the exact raw request body string — never re-serialized JSON
  signatureHeader: headers.signature,
  timestampHeader: headers.timestamp,
});
if (!ok) throw new Error('bad signature');
```
