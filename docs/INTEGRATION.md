# CORE Integration Guide (Stage 8 — INTEGRATION READY; wydany pod nazwą RADAR, produkt od 2026-12-15 to CORE)

How an external application talks to CORE: API keys with scopes, the
versioned integration API surfaces, outbound webhooks with HMAC
signatures, and the TypeScript SDK (`packages/sdk`).

Design rules that shape everything below:

- CORE does **not** integrate directly with any specific product (no
  SALDO coupling, no shared database). Stage 8 ships only stable
  contracts and surfaces; a future universal plugin is a separate product
  that would consume exactly these APIs.
- Every client application gets its **own data space**: an API key belongs
  to one integration app in one organization and can only ever see that
  organization's data. There is no organization selector on the
  integration API — the key *is* the tenant context.
- No key gets access to CORE's whole memory: knowledge access is limited
  to the key's organization and to the `knowledge:read` scope.

## 1. Concepts

| Concept | Meaning |
|---|---|
| Integration app | A named client application inside one organization (`POST /v1/integrations/apps`, session auth, admin). Disabling an app disables all its keys immediately. |
| API key | Bearer credential of one app. Secret shown **once** at creation; only a SHA-256 hash + non-secret prefix are stored. |
| Scope | Per-resource permission (`resource:read` / `resource:write`). Enforced per endpoint; a missing scope is `403 insufficient_scope`. |
| Webhook | Outbound subscription of one app to integration events, with its own signing secret. |
| Integration event | A durable fact (`mission.completed`, `mission.failed`, `approval.required`, `watch.alert`) — readable via the Event API and fanned out to webhooks. |

## 2. API keys

Create (session auth, org admin):

```
POST /v1/integrations/apps/{appId}/keys
{ "name": "billing-sync", "scopes": ["missions:read", "events:read"],
  "expires_at": null, "rate_limit_per_minute": 600 }
→ 201 { ..., "key_prefix": "rdr_1a2b3c4d", "key": "rdr_1a2b3c4d.<secret>" }
```

- The `key` field appears **only in this response**. Store it in your
  secret manager; CORE cannot show it again (only the hash is kept).
- Format: `rdr_<8 hex>.<32-byte base64url secret>`. The prefix identifies
  the key in lists and audit logs without revealing secret material.
- Authenticate with `Authorization: Bearer <key>`. This is a separate
  auth path from user sessions (cookies + CSRF are unchanged for the UI).
- **Revocation is immediate** (`POST /v1/integrations/keys/{id}/revoke`):
  the next call with a revoked, expired or disabled-app key gets `401`.
- **Rate limiting is per key** (default 600/min, configurable at
  creation); exceeding it returns `429 rate_limited`. The counter is
  exact within one API process; running multiple API replicas would
  multiply the effective limit (the counter is not shared yet).
- **Usage audit**: every authenticated call updates the key's
  `last_used_at` and `usage_count`; key lifecycle actions are written to
  the organization audit log (the secret itself is never logged).

### Scopes

| Scope | Surface |
|---|---|
| `missions:read` | Workflow read, Task surface, Verification surface |
| `missions:write` | Workflow create (draft missions) |
| `agents:read` | Agent contracts (read-only) |
| `search:read` / `search:write` | Search detail / search execution |
| `knowledge:read` | Knowledge entities (own organization only) |
| `watch:read` / `watch:write` | Watch list / watch creation |
| `usage:read` | Usage totals (current month) |
| `events:read` | Integration events |
| `audit:read` | Audit entries (own organization only) |

### What API keys can NEVER do

Sensitive surfaces have **no scope at all** and are additionally fenced
in middleware: any request carrying an API key outside `/v1/integration/*`
is rejected with `403 api_key_surface_forbidden`. That covers organization
settings and membership, model policies, budgets, approvals, learning
administration, push subscriptions — and key/webhook management itself.
Approvals in particular stay human: a key can create a *draft* mission,
but approving plans, starting missions and deciding approvals require a
CORE user session.

## 3. Integration API surfaces (all under `/v1/integration/*`)

Versioned as part of the `/v1` API and documented in the OpenAPI document
generated from the Zod contracts (`GET /v1/openapi.json`).

| Surface | Endpoints | Notes |
|---|---|---|
| Workflow | `GET /integration/missions` (cursor page), `POST /integration/missions`, `GET /integration/missions/{id}` | Creation requires the `Idempotency-Key` header and returns a **draft** with the deterministic rule-based plan (provenance `rule_based`); the response `notice` states that approval/start stay with CORE users. Model enrichment is not applied on this path. Idempotency is scoped **per API key**: replaying the same header value with the same key returns the stored response (including under concurrent duplicates — exactly one mission is created), while a different key with the same value creates its own mission. |
| Task | `GET /integration/missions/{id}/tasks` | Mission steps, read-only. |
| Verification | `GET /integration/missions/{id}/verification` | Claims with citations + report outcome, read-only. |
| Agent | `GET /integration/agents` | Versioned agent contracts incl. pyramid tier, read-only. |
| Search | `POST /integration/search`, `GET /integration/search/{id}` | Real execution over configured providers; provider statuses are returned honestly (unconfigured providers are never faked). |
| Knowledge | `GET /integration/knowledge/entities?q=` | Own organization only; full-text + trigram (no embeddings). |
| Watch | `GET /integration/watch`, `POST /integration/watch` | Same validation as the session API, including that a referenced `project_id` must belong to the key's organization (`400 validation_error` otherwise). |
| Usage | `GET /integration/usage` | Current-month model-call totals + mission cost totals. Budgets are **not** exposed. |
| Event | `GET /integration/events?type=&cursor=` | Cursor-paginated integration events of the key's organization. |
| Audit | `GET /integration/audit` | Audit entries of the key's organization only. Entries are hash-chained (migration 0010): each entry commits to the previous entry's hash, so post-hoc edits are detectable. Operators verify the chain at `GET /v1/integrations/audit-chain/verify` (session auth, org admin; the chain is global, not per-organization). |

Errors use the standard CORE envelope:
`{ "error": { "code", "message", "details", "request_id" } }`.
Relevant codes: `unauthorized` (401 — bad/revoked/expired key),
`insufficient_scope` (403, `details.required_scope`),
`api_key_surface_forbidden` (403), `rate_limited` (429),
`not_found` (404 — also returned for other organizations' objects, so
existence never leaks across tenants).

Pagination: `?limit=1..100&cursor=<opaque>`; responses carry
`next_cursor` (null at the end).

## 4. Webhooks (outbound)

Subscribe (session auth, org admin):

```
POST /v1/integrations/apps/{appId}/webhooks
{ "name": "receiver", "url": "https://example.com/radar-hook",
  "event_types": ["mission.completed", "approval.required"] }
→ 201 { ..., "secret": "whsec_…" }   // shown once
```

The secret is stored only AES-256-GCM encrypted (the worker must recover
it to sign); it never appears in lists, payloads or logs.

Events: `mission.completed`, `mission.failed`, `approval.required`,
`watch.alert`. Emission happens in the worker (mission terminal states,
newly pending approvals, watch alerts) and is **idempotent**: each source
fact has a dedupe key, and the database guarantees **exactly one delivery
row per (webhook, event)** — re-emission creates nothing.

Delivery: a `webhook.deliver` job on the existing PostgreSQL queue
(attempts with exponential backoff; after the job's 5 attempts the
delivery is dead-lettered). The delivery record (status
`pending|delivered|failed|dead`, attempts, last HTTP status, last error)
is visible at `GET /v1/integrations/webhooks/{id}/deliveries`. Pausing a
webhook marks its still-pending deliveries `dead` ('webhook not
active') at their next attempt — they are not held for resume.

Request format:

```
POST <your url>
Content-Type: application/json
X-Radar-Event: mission.completed
X-Radar-Delivery: <delivery uuid>        (idempotency key on your side)
X-Radar-Timestamp: 1760000000
X-Radar-Signature: sha256=<hex hmac>

{ "id": "<event uuid>", "type": "mission.completed",
  "created_at": "…", "data": { "mission_id": "…", "status": "completed" } }
```

Signature: `HMAC-SHA256(secret, "<timestamp>.<raw body>")`, hex-encoded.
Verify against the **raw** body and reject stale timestamps (the SDK
helper defaults to a 300 s window). Respond with any 2xx to acknowledge;
anything else (including 3xx — **redirects are never followed**) is a
failed attempt.

SSRF protection: delivery targets are validated exactly like the Stage 5
web-fetch — the host must resolve to public IPs only (checked after DNS
resolution); private/loopback/link-local targets are refused. Use public
https URLs in production.

Operational requirement: the **worker** needs the same
`ENCRYPTION_KEY_HEX` as the API to decrypt signing secrets; without it
deliveries fail honestly with that named error and retry/dead-letter as
usual.

## 5. SDK (`packages/sdk`)

TypeScript client with **zero runtime dependencies** (global `fetch` +
WebCrypto). It lives in this repository and is not published to npm.

```ts
import { RadarClient, verifyRadarWebhookSignature, radarWebhookHeaders } from '@radar/sdk';

const radar = new RadarClient({ baseUrl: 'https://radar.example.com', apiKey: process.env.RADAR_API_KEY! });

const page = await radar.listMissions({ limit: 10 });
const draft = await radar.createMission({ goal: 'Research company X' }, 'idem-2026-0001');
for await (const event of radar.iterateEvents({ type: 'mission.completed' })) {
  console.log(event.id, event.payload);
}

// In your webhook receiver (raw body!):
const headers = radarWebhookHeaders(req.headers);
const ok = await verifyRadarWebhookSignature({
  secret: process.env.RADAR_WEBHOOK_SECRET!,
  rawBody,
  signatureHeader: headers.signature,
  timestampHeader: headers.timestamp,
});
```

Errors are typed: `RadarApiError` carries `status`, `code`, `details`
(e.g. `required_scope`) and `requestId`.

## 6. Deliberately NOT in Stage 8

- **No separate plugin product** and no direct integration with any other
  system — only these contracts/surfaces.
- **No OAuth for applications** — API keys only (no OAuth flow exists in
  the codebase to build on; sessions remain the human auth path).
- No shared database or cross-product data access: a key sees only its
  own organization's integration surfaces.
- No key-based approvals, mission start, budget or policy access — by
  design, not by omission.
