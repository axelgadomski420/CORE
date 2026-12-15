# CORE — Cloudflare-only architecture (plan change, 2026-12-14; dokument z okresu nazwy RADAR)

> **Rebranding 2026-12-15:** produkt nazywa się obecnie **CORE** (decyzja właściciela). Dokument powstał pod nazwą RADAR — wystąpienia „RADAR" w treści historycznej (etapy, commity, migracje) pozostają jako zapis historii.


Owner decision (2026-12-14, supersedes the Oracle-origin plan in
RADAR_INFRASTRUCTURE.md): **everything free, Cloudflare only**, plus the
integrations needed for RADAR to genuinely watch the whole network.
This document (1) records the verified Free-plan limits, (2) maps every
component of the current Node/PostgreSQL stack onto Cloudflare, and
(3) gives the parity verdict with every hard ceiling and degradation
named. Nothing here is deployed: there is no Cloudflare account yet.

All limits below were verified on **2026-12-14** against official
Cloudflare documentation (URLs per row). Where the official docs do not
state a value, this document says so instead of repeating folklore.

## 1. Verified Free-plan limits (2026-12-14)

| Product | Free limit | Source |
|---|---|---|
| Workers | 100,000 requests/day; **10 ms CPU per invocation** (HTTP and Cron); 128 MB memory per isolate; 50 subrequests/invocation (1,000 to Cloudflare-internal services); 6 concurrent outbound connections awaiting headers; 100 workers/account | [Workers Limits](https://developers.cloudflare.com/workers/platform/limits/), [Workers Pricing](https://developers.cloudflare.com/workers/platform/pricing/) |
| Pages | 500 builds/month, 1 concurrent build, 20 min build timeout; static-asset requests free and unlimited; Pages Functions share the Workers quota; 20,000 files/site, 25 MiB/file; 100 projects/account | [Pages Limits](https://developers.cloudflare.com/pages/platform/limits/) |
| D1 | 5M rows read/day; **100,000 rows written/day**; 5 GB total storage; max 500 MB per database; 10 databases/account; 50 queries per invocation; 30 s max query time | [D1 Pricing](https://developers.cloudflare.com/d1/platform/pricing), [D1 Limits](https://developers.cloudflare.com/d1/platform/limits/) |
| KV | 100,000 reads/day; **1,000 writes/day** (1 write/s per key); 1,000 deletes/day; 1,000 lists/day; 1 GB storage; value ≤ 25 MiB; eventual consistency (≥60 s propagation) | [KV Pricing](https://developers.cloudflare.com/kv/platform/pricing), [KV Limits](https://developers.cloudflare.com/kv/platform/limits) |
| R2 | 10 GB-month storage; 1M Class A ops/month; 10M Class B ops/month; egress free | [R2 Pricing](https://developers.cloudflare.com/r2/pricing/) |
| Queues | 10,000 operations/day (a typical delivery = write+read+delete = 3 ops ⇒ ~3,300 messages/day); retention 24 h (fixed); message ≤ 128 KB | [Queues Pricing](https://developers.cloudflare.com/queues/platform/pricing), [Queues Limits](https://developers.cloudflare.com/queues/platform/limits/) |
| Workflows | 3,000 steps/day; requests shared with Workers (100k/day); 10 ms CPU per invocation; 1 GB-month state storage; ≤1,024 steps/workflow; 100 concurrent instances/account; completed-instance retention 3 days | [Workflows Pricing](https://developers.cloudflare.com/workflows/reference/pricing/), [Workflows Limits](https://developers.cloudflare.com/workflows/reference/limits/) |
| Cron Triggers | **5 triggers per account**; minimum interval 1 minute; UTC only; scheduled() wall time 15 min, CPU 10 ms | [Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers), [Workers Limits](https://developers.cloudflare.com/workers/platform/limits/) |
| Durable Objects | Available on Free **only SQLite-backed** (KV-backed DO is Paid): 100,000 requests/day; 13,000 GB-s duration/day; SQLite 5M rows read / 100k rows written per day; 5 GB stored | [DO Pricing](https://developers.cloudflare.com/durable-objects/platform/pricing) |
| Vectorize | 5M stored dimensions; 30M queried dimensions/month; 100 indexes/account; ≤1,536 dimensions/vector | [Vectorize Pricing](https://developers.cloudflare.com/vectorize/platform/pricing) |
| Workers AI | **10,000 Neurons/day per account** (shared pool, resets 00:00 UTC); overage fails on Free | [Workers AI Pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/) |
| Browser Run (ex-Browser Rendering) | 10 browser-minutes/day; 3 concurrent browsers; 60 s browser timeout; 5 crawl jobs/day | [Browser Run Pricing](https://developers.cloudflare.com/browser-run/pricing/), [Limits](https://developers.cloudflare.com/browser-run/limits/) |
| Cache | Tiered Cache (Smart Topology) is free on all plans; **Cache Reserve is NOT free** (paid add-on, no free pool). Plain CDN caching is free | [Tiered Cache](https://developers.cloudflare.com/cache/about/tiered-cache), [Cache Reserve](https://developers.cloudflare.com/cache/advanced-configuration/cache-reserve) |
| Workers Logs | From 2026-12-01: 0.5 GB/day ingestion, 7-day retention, shared account pool; after the limit Cloudflare **stops ingesting** until reset | [Observability Pricing](https://developers.cloudflare.com/observability/pricing/) |
| Web Crypto | Full `crypto.subtle` surface incl. PBKDF2 (deriveBits/deriveKey), HKDF, AES-GCM, HMAC, SHA-256; **Argon2 and scrypt do not appear in the official supported-algorithms table** (no native support); **no official PBKDF2 iteration cap is published** | [Web Crypto API](https://developers.cloudflare.com/workers/runtime-apis/web-crypto) |
| Workers fetch | Fetch addressed directly at an IP is not allowed (URLs only); error 1024 = subrequest to a Cloudflare IP; error 1021 = host unreachable for a Worker; custom ports in subrequests are ignored | [Workers Limits](https://developers.cloudflare.com/workers/platform/limits/), [Known issues](https://developers.cloudflare.com/workers/platform/known-issues) |

**Not confirmed from official sources (do not plan on these):** a
PBKDF2 iteration ceiling; an explicit official statement that Workers
fetch blocks RFC-1918 destinations as a class (only IP-literal fetches,
Cloudflare-IP fetches and unreachable-host errors are documented); the
definitive list of Workers AI models excluded from the Free allocation;
a per-zone Cron Trigger limit (only the per-account limit of 5 is
documented). One official inconsistency: Workers Limits lists a 64 MiB
max script size while Workflows Limits still lists 3 MB for Free — plan
against the lower value wherever Workflows are involved.

## 2. Where the current RADAR breaks the Free limits

| Current component | Free-plan collision | Free workaround inside the platform |
|---|---|---|
| Password hashing with **scrypt** (`@radar/domain/password.ts`, Node `crypto.scrypt`) | scrypt is not in WebCrypto; a pure-JS/WASM scrypt at production parameters will not fit 10 ms CPU | PBKDF2-HMAC-SHA256 via WebCrypto (hardware-fast, async) with a high iteration count — the count must be benchmarked against the 10 ms CPU budget on the platform (no official cap is published). Sessions in the CF edition should prefer **API keys / passkeys (WebAuthn)** and treat password auth as a degraded path |
| Web Push payload encryption (AES-128-GCM + ECDH, `web-push` library) | The Node library does not run on Workers; CPU budget is tight but WebCrypto AES-GCM/ECDH are native and fast | Re-implement the RFC 8291/8188 encryption with WebCrypto (small, well-specified); VAPID JWT with ES256 via WebCrypto. **Built in CF-3** (`apps/cloudflare/src/push.ts`), proven by independent decryption in tests — see §7 |
| Long missions (multi-step research, provider fan-out) in one request/worker job | 10 ms CPU per invocation (wall-clock waiting on fetch does **not** count as CPU), 50 subrequests per invocation, no long-running process | Decompose into **Workflows steps** (3,000 free steps/day, wall-clock per step unlimited) fed by **Queues** (~3,300 deliveries/day) and Cron Triggers; each step is a fresh 10 ms CPU budget. Total daily throughput is the ceiling, not per-request time. **Built in CF-2**: one Workflow instance per mission, one engine advance per `step.do`, D1 step budget enforcing the same 3,000/day with reserve-before-start (see §6) |
| Permanent worker loop polling a PG job queue | No long-running processes exist on Workers | Cron Triggers (≥1 min) + Queues consumers + Workflow instances replace the loop |
| PostgreSQL `pg_trgm` / full-text / composite FK tenant isolation | D1 is SQLite: no pg_trgm, no composite FKs, no `jsonb` operators | FTS5 (SQLite built-in) for text search; tenant isolation by `organization_id` predicates + tests (same discipline as the CF-1 slice); JSON stored as TEXT with application-side canonicalization |
| Audit hash chain insert with `SELECT … FOR UPDATE` head lock | D1 has no row locks / pgcrypto | WebCrypto SHA-256 + UNIQUE(prev_hash) constraint + bounded retry (implemented in CF-1, `apps/cloudflare/src/db.ts`) |
| Embeddings in pgvector | — (fits) | Vectorize free pool is generous (5M stored dims); queried-dimensions pool (30M/month) is consumed by index size × queries, so large indexes eat the query budget — named ceiling |
| File/object storage (S3) | — (fits) | R2 free tier (10 GB-month, free egress) |

## 3. Component mapping (current stack → Cloudflare-only)

| Current | Cloudflare-only | Free limit that binds | Risk / notes |
|---|---|---|---|
| API (Fastify on Node) | **Workers** (plain fetch handler or Hono) | 10 ms CPU, 50 subrequests, 100k req/day | CPU-heavy handlers must move work to steps/queues. CF-1 uses a dependency-free router |
| PostgreSQL + pgvector | **D1** (+ **Vectorize** for embeddings) | 100k rows written/day, 500 MB/database, 5 GB total | Write amplification is the binding constraint: snapshots, audit rows, ledger rows all consume the same daily pool. Retention/pruning becomes a product feature, not housekeeping |
| PG job queue + worker loop | **Queues** + **Cron Triggers** + **Workflows** | ~3,300 queue deliveries/day; 3,000 workflow steps/day; 5 cron triggers/account | Retries/dead-letter semantics exist in Queues; ordering is not guaranteed (same as now) |
| Cron inside worker (due watches, digests) | **Cron Triggers** | 1-minute minimum interval, UTC | One trigger can fan out to all due work (CF-1 pattern) |
| S3-compatible storage | **R2** | 10 GB-month | Fine for documents/exports at RADAR's scale |
| Sessions (cookie + hashed token in PG) | **D1** (same hash pattern) or KV | KV writes are scarce (1,000/day) — sessions belong in D1, not KV | KV is for config/feature flags, not per-request writes |
| Cache / static PWA | **Pages** (+ Tiered Cache free) | 500 builds/month | Static assets are free and unlimited — the PWA is the easiest move |
| Web Push sending | **Workers + WebCrypto** | 10 ms CPU (native crypto OK) | Push *receiving* in the PWA is unchanged (browser-side) |
| Model router / AI calls | **Workers AI** free pool + external APIs from Workers | 10,000 Neurons/day total | This is a hard product ceiling: free-tier AI is a daily ration shared by all users, not per-user. BYOK external providers (OpenRouter etc.) remain `unconfigured` without keys, exactly as now |
| Browser-based fetching (none in core; Browser Rendering was a candidate) | **Browser Run** | 10 browser-minutes/day | Effectively a demo quota — JS-heavy page fetching cannot be a free production path |
| Logs/observability | **Workers Logs** | 0.5 GB/day, 7-day retention, ingestion stops at the cap | Production debugging on Free is time-boxed by retention |
| Rate limiting / per-key counters | **Durable Objects (SQLite)** | 100k DO requests/day, shared SQLite pools with D1 class limits | The platform-correct answer — **built in CF-2** (`src/ratelimit.ts`, one DO per API key, atomic fixed-window counter). The CF-1 per-isolate counter remains only as a named fallback for binding-less test envs |
| SSRF protection with DNS resolution | **URL rules only** (no DNS API in Workers) | — | **Named weakening**: hostname→private-IP rebinding cannot be detected inside a Worker; platform blocks IP-literal fetches and Cloudflare-IP fetches but publishes no RFC-1918 guarantee. See `apps/cloudflare/src/providers.ts` |

## 4. Verdict — parity is NOT achievable on Free; this is the maximum

A **full-parity** Cloudflare edition does not exist within the Free
plan. The blockers are quantitative, not architectural:

1. **100,000 D1 rows written/day** caps total system writes
   (snapshots + alerts + audit + ledger + jobs combined).
2. **10,000 Workers AI Neurons/day per account** caps all AI use for
   all users together.
3. **~3,300 queue deliveries/day and 3,000 workflow steps/day** cap
   background work.
4. **100,000 worker requests/day** caps API traffic.
5. **10 ms CPU per invocation** bans scrypt-class password hashing and
   any CPU-heavy in-request processing (large parses, big diffs of
   200 KB snapshots are already a budget item, not a given).
6. **Browser Run: 10 minutes/day** — no real browser fetching.
7. **Workers Logs stop ingesting at 0.5 GB/day**, 7-day retention.

What CAN be built — the **RADAR CF edition**, and what CF-1 proves:

- The **monitoring heart at full functional parity**: sources registry,
  watch targets, cron checks, snapshots, diff, deduplicated alerts,
  API-key auth, chained audit — same rules and algorithms as the main
  stack (CF-1, `apps/cloudflare/`).
- The **PWA on Pages** at parity (static hosting is genuinely free).
- **Read-heavy APIs and registry/search lookups** within the request
  and rows-read budgets (5M rows read/day is comparatively generous).
- **Workflows/Queues-based missions** with a hard daily step budget —
  missions become a rationed resource with honest `insufficient_budget`
  style states, never silently degraded quality.

Named degradations of the CF edition (never hidden):

- No user sessions/passwords in CF-1: API-key auth only; password auth
  would return as PBKDF2 (weaker than scrypt at equal CPU) or passkeys.
- SSRF guard is URL-rules-only (no DNS pinning/rebinding detection).
- ~~Rate limiting is per-isolate until a Durable Object counter is built~~ — resolved in CF-2: the counter is a SQLite Durable Object per API key; the per-isolate counter survives only as an explicitly named fallback when the binding is absent (unit-test envs), never in the production config.
- AI features share one 10k-Neuron daily pool for the whole account.
- Biała Lista has no CF adapter in CF-1 (the main-stack adapter is
  Node-side; from this VM its host also blocks TLS — from Cloudflare's
  edge the situation may differ, but unverified means unclaimed).
- ~~Web Push sending is designed (WebCrypto) but not built in CF-1~~ — resolved in CF-3: the protocol is implemented on WebCrypto and delivers for watch alerts, terminal missions and approval steps (§7). What remains different from the monolith: subscriptions belong to an API key's organization (there are no user sessions here), and per-event fan-out is capped by the Free plan's subrequest budget (named cap in code, truncation audited).
- Multi-tenant isolation in D1 rests on `organization_id` predicates
  and tests — SQLite has no composite FKs to enforce it in the schema.

**Recommendation:** treat the CF edition as the owner's free production
track for monitoring + PWA + light API, and keep the Node/PostgreSQL
monolith as the full edition (it remains the reference implementation
and the only place some features exist). Both share contracts, provider
definitions and algorithms; neither pretends to be the other.

## 5. What CF-1 built (proof, not plan)

`apps/cloudflare/` — one Worker + D1:

- D1 schema (`migrations/0001_init.sql`, `0002_integrations.sql`):
  sources, watch_targets, snapshots, alerts, api_keys (Stage 8 hash
  pattern), audit_logs + audit_chain_head (Stage 8-audit chain, same
  canonicalization as `@radar/domain`).
- Cron every 15 min → due watch checks for types: `url`, `rss`, `krs`,
  `eli`, `bzp`, `gdelt`, `nbp`, `hackernews` — providers ported to
  Workers fetch with health evidence recorded per run.
- HTTP API: `/healthz`, `/readyz`, `/v1/sources` (+ `verify` probes),
  watch CRUD + manual `check`, `/v1/alerts`, `/v1/audit/verify`.
- Miniflare tests with a local HTTP fixture server (RSS/page/KRS):
  baseline→change→alert, dedupe on repeated transitions, cross-key
  isolation, chain verification + tamper detection, SSRF rule tests.

Deploy still needs the owner's Cloudflare account, a real D1 database
and a domain — see FINAL_READINESS.md (CF gate) and
docs/runbooks/STAGING.md.

## 6. What CF-2 built (missions + rate-limit counter)

`apps/cloudflare/` grows from the monitoring slice into the mission
engine, on the same Worker + D1:

- **Missions as Workflows** (`migrations/0003_missions.sql`,
  `src/missions.ts`, `src/workflow.ts`, `src/executor.ts`): the Core
  Engine model ported — `workflow_templates` seeded with
  `company-research` and `market-scan` **as data** (verbatim from the
  monolith's migration 0004; the DB copy is the runtime source),
  `missions` + `mission_steps` with the step states
  queued/running/waiting_approval/blocked/done/failed/dead. The D1
  rows are the checkpoint: `advanceMission` performs at most one step
  attempt and persists it before anything else happens, so restarts
  resume from `mission_steps`, never from memory.
- **Executor decision — real Workflows, verified locally.** The brief
  allowed an in-process fallback if Miniflare v5's Workflows support
  proved immature. It did not: the installed `miniflare@5.20261208.1`
  ships the full Workflows engine (its type definitions expose the
  engine service, workflow exporters and instance introspection), the
  official docs confirm local development support and — decisively
  for the approval gate — that **an event sent before an instance
  reaches `waitForEvent` is buffered and delivered when it gets
  there**. A spike (DO RPC + a two-step Workflow run to `complete`)
  and then the full suite ran against the real binding:
  `MissionWorkflow` (one instance per mission, instance id = mission
  id) calls `advanceMission` inside `step.do`, and approvals resume
  it via `sendEvent`. The executor abstraction still exists
  (`src/executor.ts`): production and tests select the Workflow
  executor; the in-process executor drives the identical engine loop
  only when the binding is absent, is covered by its own test, and is
  reported as `executor: 'in-process'` on mission creation so the
  mode is never ambiguous.
- **Approval gate parity**: `external_draft` steps (and any step with
  `requires_approval`) park in `waiting_approval` before any budget
  consumption or execution. The API records the decision in D1 (the
  source of truth) and only then wakes the instance; an approved
  draft step records `drafted: true, sent: false` — nothing is sent,
  exactly as in the monolith. Rejection blocks the step and the rest
  of the mission and fails it with `approval_rejected`.
- **Step budget** (`step_budget_days`): the Free plan's 3,000
  Workflow steps/day are an **account** limit, so the counter is
  deliberately account-global, not per-organization. Creation
  reserves the template's step count atomically (one conditional
  UPDATE; no partial reservations); first attempts draw the
  reservation down, retries draw on the day pool; completion/failure
  releases what is left. A mission that does not fit is refused at
  creation with `429 step_budget_exhausted` (and mid-run exhaustion
  parks the mission in `blocked` with the same code) instead of
  dying inside the platform quota. The limit is env-configurable
  (`WORKFLOW_STEPS_DAILY_LIMIT`, default 3000); `GET /v1/usage/steps`
  reports day/limit/reserved/consumed/available.
- **Rate limiter on a Durable Object** (`src/ratelimit.ts`): one
  SQLite-backed DO per API key (`idFromName`), fixed 60 s window,
  per-key limit from the `api_keys` row (600/min default). The
  increment is a single SQLite `INSERT … ON CONFLICT … RETURNING`
  inside the single-threaded object — atomic under parallelism
  (suite proof: 8 parallel requests against a limit of 5 admit
  exactly 5; the rest get 429 with `Retry-After`). `consume(limit,
  nowMs)` takes time as a parameter, so the window reset is proven
  deterministically. Revocation/expiry are still checked in D1 on
  every request before the DO is consulted.
- **API**: `POST /v1/missions` (scope `missions:write`, required
  `Idempotency-Key` with the Stage 8 per-key namespace and stored
  replay), `GET /v1/missions`, `GET /v1/missions/:id`,
  `POST /v1/missions/:id/approve|reject` (scope `missions:approve`),
  `GET /v1/usage/steps` — all mission events in the CF-1 audit hash
  chain.

Named CF-2 limits/degradations:

- Step **retries consume budget per attempt** (a Workflow `step.do`
  is the unit the platform counts); the template estimate reserves
  first attempts only, so a retry-heavy day can still hit the cap —
  the mission then blocks honestly instead of overrunning it.
- No backoff sleep between retries in the engine (the monolith's
  `backoff_ms` is carried in template data but not slept on; Workflow
  step retries own timing concerns in production, and the checkpoint
  state — not the delay — is the correctness property).
- The approval wait uses a 24 h `waitForEvent` timeout that is
  caught and re-entered; a mission can therefore wait for a decision
  indefinitely while the instance lives, but completed-instance
  retention on Free is 3 days — long-parked missions are a rationed
  resource like everything else here.
- Provider steps cover the agents the CF adapters can serve
  (SEARCH→GDELT+HN, BUSINESS→KRS/ELI, MARKET→GDELT+NBP). Any other
  provider agent fails its step honestly (`no CF provider adapter`)
  and the mission fails — nothing is faked.

## 7. What CF-3 built (Web Push on WebCrypto)

`apps/cloudflare/src/push.ts` — the Web Push protocol implemented
from scratch on WebCrypto, because the monolith's `web-push` library
is Node-only. The implementation was written against the RFC texts
(verified 2026-12-14, not from memory):

- **VAPID (RFC 8292)**: JWT with header `{"typ":"JWT","alg":"ES256"}`,
  claims `aud` = the push endpoint's origin (§2, MUST), `exp` 12 h
  ahead (MUST be ≤ 24 h), `sub` = the configured contact URI;
  sent as `Authorization: vapid t=<jwt>, k=<base64url public key>`.
  WebCrypto's ECDSA signature is already the JWS P1363 (R‖S)
  encoding, so no DER conversion exists to get wrong. The private
  key is imported from a JWK in env (`VAPID_PRIVATE_KEY_JWK`, a
  secret); the public key comes from `VAPID_PUBLIC_KEY` or is
  derived from the JWK's x/y.
- **Encryption (RFC 8291 + RFC 8188)**: ephemeral P-256 ECDH against
  the subscription's `p256dh`, then the §3.4 derivation written out
  as explicit HMAC-SHA-256 steps (PRK_key = HMAC(auth_secret,
  ecdh_secret); IKM = HMAC(PRK_key, "WebPush: info"‖0x00‖ua_public‖
  as_public‖0x01); PRK = HMAC(salt, IKM); CEK/NONCE from the
  "Content-Encoding: aes128gcm"/"nonce" infos) — explicit HMAC
  instead of `subtle` HKDF, so the code can be audited line-by-line
  against the RFC pseudocode. Body = RFC 8188 §2.1 header (salt 16 ‖
  rs=4096 ‖ idlen ‖ 65-octet keyid) + one AES-128-GCM record
  (plaintext ‖ 0x02).
- **Data model** (`migrations/0004_push.sql`): `push_subscriptions`
  owned by the creating key's organization (no user sessions in this
  edition), plus the monolith's one-shot claim markers ported —
  `alerts.push_notified_at`, `missions.push_terminal_notified_at`,
  `mission_steps.push_notified_at`. Every notify path claims its
  marker with a conditional UPDATE **before** sending, so cron runs,
  Workflow replays and manual checks can never deliver an event
  twice.
- **Events**: new WATCH alert (hooked in `runWatchCheck`, covering
  both cron and the manual check route), mission done/failed
  (hooked in the engine's `finalizeMission`), step parked in
  `waiting_approval` (hooked at the approval gate). Payload is the
  monolith's minimal `{title, body, type, url}` with generic texts.
  Delivery is best-effort outside the critical path: 404/410 delete
  the subscription, other failures are counted and audited
  (`push.delivered` / `push.subscription_removed` / `push.skipped`),
  and nothing ever throws into the cron run or Workflow step.
- **API**: `GET /v1/push/config` (configured state + public key),
  `POST|GET /v1/push/subscriptions`, `DELETE
  /v1/push/subscriptions/:id`, `POST /v1/push/unsubscribe` — scopes
  `push:read`/`push:write`; subscription key material is validated
  (65-octet uncompressed point, ≥16-octet auth secret); list
  responses expose only the endpoint host. Without a valid VAPID
  JWK: config reports unconfigured, subscribe returns 503
  `push_unconfigured`, sends are skipped with an audit entry —
  monolith parity.
- **Proof**: the suite's fake push service captures the raw request;
  the test verifies the JWT signature with node:crypto against the
  `k=` key and **decrypts the body with an independent node:crypto
  implementation of RFC 8291/8188**, recovering the exact payload
  JSON. That decryptor was additionally cross-checked against the
  production `web-push` library's own ciphertext (and vice versa)
  during development, so the WebCrypto implementation is validated
  against a third-party reference. 410-cleanup, claim-once semantics
  for all three event types and the unconfigured behaviour are
  covered; 35/35 Miniflare tests green (15 CF-1 + 12 CF-2 + 8 CF-3).

Named CF-3 limits/degradations:

- **Fan-out cap**: one invocation has 50 subrequests on Free; a
  single event delivers to at most 40 subscriptions
  (`MAX_PUSH_SUBSCRIPTIONS_PER_EVENT`), the rest are reported as
  `truncated` in the audit entry — an organization with more
  subscriptions than that needs the fan-out moved to a Queue.
  **Superseded by CF-6 (§10)** for the queue-bound deployment: the
  cap now applies only to the synchronous fallback mode.
- **No delivery ordering or retry guarantee**: as in the monolith,
  a failed delivery is final for that event (the claim marker is
  already consumed); push services themselves offer no ordering.
- Push endpoints pass the same URL-level SSRF rules as every other
  outbound fetch in this edition (public https origins on the
  default port pass; the named DNS-rebinding caveat of §4 applies
  here too).
- The VAPID private key exists only as an env secret; key rotation
  invalidates existing browser subscriptions' `applicationServerKey`
  binding operationally (browsers must re-subscribe) — same as any
  Web Push deployment, stated so it is not discovered by accident.

## 8. What CF-4 built (Sejm / dane.gov.pl / GitHub watch adapters)

The three sources that were registry-only since CF-1 are now real
watch types (`sejm`, `dane-gov-pl`, `github` — the registry ids),
on the unchanged snapshot → diff → deduplicated alert → push path.
Endpoints were live-verified from the RADAR VM on 2026-12-14 before
any code was written; the adapters were then also smoke-run against
the live APIs (Sejm term 10: 176 sitting days, latest proceeding 71
with 145 votings; dane.gov.pl query `powietrze`: 54 datasets; GitHub
`axelgadomski420/RADAR#repo`: upstream remaining reported).

- **Sejm** (`api.sejm.gov.pl/sejm`): target `"<term>"` fetches the
  votings index (`/term{n}/votings` → `[{date, proceeding,
  votingsNum}]`) plus the latest proceeding
  (`/term{n}/proceedings/{m}` — title, dates, agenda text);
  `"<term>/<proceeding>"` fetches that proceeding plus all its
  votings (`/term{n}/votings/{m}` — topic and yes/no/abstain
  counts). The whole-term `/proceedings` list (~862 KB of agenda
  HTML) is deliberately never fetched — the index carries the same
  change signal. Rate-limit headers say `q=60;w=1` (60/s); cron
  checks are sequential, so no local guard is needed, and a 429
  still surfaces as `rate_limited`. Unknown term answers `200 []`
  upstream and is reported as `not_found`; unknown proceeding is a
  real 404. There is still no verified Senat API — no adapter, no
  registry row, exactly as in CF-1.
- **dane.gov.pl** (API 1.4, JSON:API): target `"dataset:<id>"` (bare
  id normalized) watches one dataset's structured fields
  (title/modified/resource_modified/resources count/formats —
  volatile download/view counters excluded so they cannot
  manufacture alerts); any other text is a catalog search
  (`q`, `per_page=25`, `sort=-modified`, `<mark>` highlight tags
  stripped from titles). Unknown dataset id is a 404 →
  `not_found`. No rate-limit headers were observed upstream; a 429
  would surface as `rate_limited`.
- **GitHub** (REST): target `"owner/repo"` watches releases +
  commits + open issues (3 requests/check; PRs filtered out of the
  issues feed, author e-mails never stored); a
  `#releases|#commits|#issues|#repo` suffix narrows to one feed
  (1 request). Pasted repo URLs are normalized. Targets are
  validated at creation for all three types (400 `invalid_target`),
  and GitHub watches require `schedule_minutes >= 15`.
- **GitHub budget guard** (`provider_budget_hours`, migration 0005):
  unauthenticated GitHub allows 60 core requests/hour **per egress
  IP**, and Workers egress IPs are shared with other tenants — the
  live check showed `x-ratelimit-remaining` moving without our
  spending, so the upstream bucket is never exclusively ours. The
  edition therefore enforces its own hard hourly budget in D1
  (default 50/hour unauthenticated, 4,500/hour with the
  `GITHUB_TOKEN` secret, `GITHUB_HOURLY_BUDGET` overrides),
  account-global like the CF-2 step budget because the limit it
  protects is global. The exact request count is reserved with one
  conditional UPDATE **before** any upstream call; exhaustion
  spends nothing, returns `status: 'skipped'` (manual check: 429
  with `retry_at`), moves the next run to the window reset, and
  writes a `watch.check_skipped` audit entry. Upstream
  `x-ratelimit-remaining` is stored in each GitHub snapshot summary
  as evidence; an upstream 403-with-remaining-0/429 maps to
  `rate_limited` with `retry_at`, distinct from a local skip.
  Verify probes (`POST /v1/sources/:id/verify`) exist for all three
  sources; the GitHub probe spends through the same guard.
- **Migration 0005** rebuilds `watch_targets` to widen the type
  CHECK. D1 always enforces foreign keys and
  `defer_foreign_keys` does not stop `ON DELETE CASCADE` when the
  parent table is dropped (Cloudflare docs, verified 2026-12-14),
  so snapshots/alerts are backed up and restored around the swap;
  the suite re-applies the migration over live data and asserts row
  counts survive.

Named CF-4 limits/degradations:

- **GitHub unauthenticated monitoring is a ration, not a firehose**:
  at 50 guarded requests/hour, ~4 composite watches on a 15-minute
  schedule (or ~16 single-feed watches) exhaust the edition's
  budget and further checks skip honestly until the next hour. A
  token (owner decision, secret) lifts this by two orders of
  magnitude; conditional-request/ETag caching is not implemented
  (unauthenticated 304s count against the limit anyway).
- The local budget counts **our** requests only; other tenants on
  the same egress IP can still exhaust the upstream bucket first —
  that surfaces as `rate_limited`, never as a fake success.
- Sejm term watches see the last 25 sitting days plus the latest
  proceeding's agenda; a retroactive edit to an old proceeding is
  only caught by a proceeding-specific watch. dane.gov.pl query
  watches see the 25 most recently modified matches; a new dataset
  that does not enter that window does not alert.
- Registry-only sources remain: Wikidata, Wikipedia, EUR-Lex
  CELLAR, Open-Meteo (connected, no adapter), Common Crawl/RSSHub
  (unstable), Cloudflare Radar (unconfigured, token + CC BY-NC
  licensing decision). Next slice by value: adapters for
  Wikidata/Wikipedia/EUR-Lex, or push fan-out via Queues.

## 9. What CF-5 built (Wikidata / Wikipedia / EUR-Lex watch adapters)

Promoted the last three registry-only knowledge/government sources
to watch types on the same snapshot → structuredDiff → alert →
dedupe → push path (migration `0006_cf5_watch_adapters.sql` widens
the `watch_targets` CHECK with the same backup/restore rebuild as
0005; no new tables — configuration lives in `target_ref`):

- **Wikidata** (`wikidata`, target `Q<id>` or `Q<id>#P<id>,…`): one
  `wbgetentities` request per check (labels|descriptions|claims|
  sitelinks, languages pl|en). The snapshot is a canonical record:
  PL/EN labels and descriptions, sitelink count, and one top-level
  `claim_P…` field per property holding the sorted canonical
  mainsnak values — so the structured diff names the exact property
  that changed, and statement ids/references (pure serialization
  churn) cannot manufacture alerts. A non-`normal` rank is kept as
  signal. Unknown QIDs return HTTP 200 with a `missing` marker —
  checked explicitly, surfaced as `not_found` + health error.
- **Wikipedia** (`wikipedia`, target `[lang:]Title`, default `pl`,
  optional `#content`): one Action API request per check
  (`prop=revisions|categories`, plus `extracts` in content mode).
  Revisions mode snapshots the latest revision's
  id/parent/timestamp/editor/comment, size and categories — the
  extract is deliberately excluded, so a text-only edit does not
  alert there; `#content` mode adds the lead extract's SHA-256 and
  length, where the text itself is the signal. Missing pages carry
  a `missing` marker, checked explicitly.
- **EUR-Lex** (`eur-lex`, registry row `eur-lex-cellar`): a guarded
  SPARQL-template mode ONLY — see the decision box below. The
  target is the user's SELECT query; creation requires `LIMIT n`
  (1–1000) and rejects SPARQL Update keywords and `SERVICE`
  federation. Rows serialize canonically (`var=value`, sorted) into
  the standard text-diff path. The adapter timeout
  (`EURLEX_TIMEOUT_MS`, default 20 s, clamped 1–30 s) turns the
  endpoint's slow query classes into an honest `timeout` error with
  health evidence; the cron can never hang on this source.

**EUR-Lex decision (live evidence, 2026-12-14).** The direct
"watch a CELEX document" mode was REJECTED, on measurements taken
from the RADAR VM before coding: CELLAR REST content negotiation
on `/resource/celex/32016R0679` (Accept: application/rdf+xml)
redirects to `/rdf/object/full` — **62,364,518 bytes in 26.3 s**,
over this stack's 2 MB response cap. Resolving CELEX → work over
SPARQL is equally unviable: a literal pattern match on
`cdm:work_id_document` returns **0 rows in 0.57 s** for a CELEX
whose triple demonstrably exists (false negative), while
`STR()`/`CONTAINS()` filter scans answer correctly but take
**52.6 s / 57.1 s**. What does work, verified repeatedly:
subject-bound queries against a known CELLAR work URI
(**0.55–0.8 s**, correct GDPR metadata), which is exactly the
template class the adapter and the verify probe use. The registry
status is therefore downgraded `connected` → **`unstable`** (the
CF-1 "connected" rested on a trivial SELECT; watch-grade usage is
what the status must describe), and `format=` negotiation remains
inconsistent (406 in CF-1, 200 once in CF-5) — the adapter uses the
documented `Accept: application/sparql-results+json` header.

**Post-build live smoke** (built adapters, real endpoints,
2026-12-14): Wikidata Q270 full — 391 claims / 200 properties →
8,792-char canonical snapshot in 1.6 s (vs the 265 KB raw entity);
`Q270#P31,P625` — 10 claims, 399 chars; unknown QID → `not_found`;
Wikipedia `pl:Warszawa` — revision 81486159 (2026-12-10) in both
modes, content mode with extract hash; EUR-Lex subject-bound GDPR
query — 2 rows in 0.68 s.

Named CF-5 limits/degradations:

- **Wikimedia fair use**: one request per check and a descriptive
  User-Agent whose contact is a placeholder
  (`contact: not-configured`) — the operator must substitute a real
  contact before production (Wikimedia's UA policy); nothing about
  the placeholder is presented as a configured contact.
- A whole-entity Wikidata watch on a very large entity is bounded
  by the 2 MB response cap and the 200,000-char snapshot cap: the
  canonical form is ~30× smaller than raw (Q270: 8.8 KB), but an
  extreme entity could still truncate — the property filter is the
  intended tool there, and truncation would show as perpetual
  diffs, not silence.
- EUR-Lex stays `unstable`: only the subject-bound template class
  is proven fast; any other user template may hit the adapter
  timeout and fail checks honestly until rewritten.
- Registry-only sources remain: Open-Meteo (connected, no
  adapter), Common Crawl/RSSHub (unstable), Cloudflare Radar
  (unconfigured, token + CC BY-NC licensing decision), Senat (no
  verified API, no row). Next slice by value: push fan-out via
  Queues.

## 10. What CF-6 built (Web Push fan-out via Queues)

CF-3's synchronous delivery spent the triggering invocation's
subrequests, capping fan-out at 40 subscriptions per event. CF-6
splits production from delivery (`src/pushqueue.ts`, migration
`0007_push_queue.sql`):

- **Producer**: the CF-3 claim functions (`notifyWatchAlert`,
  `notifyMissionTerminal`, `notifyStepApproval` — moved from
  `push.ts` to `pushqueue.ts`, same conditional-UPDATE claims, same
  at-most-once contract) now call the fan-out producer. It writes one
  `push_deliveries` row per subscription of the organization
  (statuses `queued → sent | gone | failed → dead`, plus the
  produce-time terminal `budget_skipped`), reserves the day's queue
  operation budget, and enqueues one message per delivery. The
  message body is only `{ delivery_id, subscription_id, type }` —
  no payload text, no endpoint, no key material; the consumer
  rebuilds the generic payload from the event type and reads the
  subscription from D1.
- **Consumer**: the same Worker's `queue()` handler settles each
  delivery with the unchanged CF-3 wire protocol
  (`sendPushMessage`): 2xx → `sent`; 404/410 → subscription deleted,
  delivery `gone`; other failures → `failed` + queue retry; on the
  last allowed attempt the delivery is settled `dead`, audited
  (`push.delivery_dead`) and acked. Consumer sizing in
  `wrangler.toml` is conservative against the 50-subrequest limit:
  `max_batch_size = 10` (at most 10 push fetches per consumer
  invocation), `max_concurrency = 5`, `max_retries = 3` (matching
  `PUSH_QUEUE_MAX_ATTEMPTS` in code), `retry_delay = 60` s. A
  dead-letter queue (`radar-push-dlq`) is configured as the platform
  safety net for **unhandled consumer crashes only** — application
  failures are settled on the delivery row and acked, so they never
  reach the DLQ by design.
- **Operation budget**: the Free plan allows 10,000 queue operations
  per day per account; one delivered message costs 3 (write + read +
  delete). The producer reserves `3 × batch` in `queue_budget_days`
  (one conditional UPDATE, the CF-2 reservation discipline) BEFORE
  enqueueing. The enforced default limit is **9,000 ops/day — a
  1,000-op (10%) margin** for redeliveries (each queue retry costs
  extra read operations the producer cannot reserve in advance) and
  any other queue traffic on the account; `PUSH_QUEUE_OPS_DAILY_LIMIT`
  overrides it. Exhaustion is honest: no message is enqueued, every
  delivery row of the event is settled `budget_skipped`, the event
  row's own `push_deliveries_skipped` counter grows by the batch
  size, and a `push.fanout` audit entry records mode, status and
  counts. The event keeps its claim marker (a replay will not fan
  out again) — but a skipped delivery is visible in
  `GET /v1/push/deliveries`, counted on the event and audited, never
  reported as delivered.
- **API**: `GET /v1/push/config` now reports `fanout_mode`
  (`queue` | `sync_fallback`) and, in queue mode, today's
  `queue_budget` (limit / ops_reserved / ops_available /
  messages_reserved). `GET /v1/push/deliveries` (scope `push:read`,
  own organization only, `limit`/`offset` pagination, optional
  `status` filter) exposes the fan-out's source of truth; endpoints
  are shown as hosts only, as with subscriptions.
- **Fallback**: without the `PUSH_QUEUE` binding (dev/test
  contexts), fan-out uses the CF-3 synchronous sender (cap 40) and
  reports `fanout_mode: 'sync_fallback'` in the config response and
  the `push.fanout` audit entry. Production `wrangler.toml` always
  binds the queue. Without VAPID, the producer enqueues nothing
  (`push_unconfigured` parity with CF-3/the monolith).
- **Proof**: Miniflare v5 supports queues natively (producer binding
  `{ type: 'queue' }` + consumer trigger `{ type: 'queue', … }`,
  verified against the installed package's types), so the suite
  exercises the **real binding and the real queue() handler** —
  messages produced inside a watch check are delivered by
  Miniflare's queue service and settle asynchronously; tests poll
  D1 until settlement. Scenarios: 60 subscriptions (above the old
  cap) → 60 deliveries, all `sent`, one captured request decrypts to
  the exact CF-3 payload; duplicate event → no second deliveries;
  410 for a 5-subscription subset → only those `gone` and deleted,
  55 `sent`; push service 500 → retries exhaust into `dead` with
  attempts = 3 and 55 `push.delivery_dead` audit entries; budget
  driven to 591/600 → org-b's 5 deliveries `budget_skipped`, zero
  queue messages, counter = 5 on the alert, org isolation on the
  deliveries endpoint; fallback instance delivers synchronously and
  names itself in the audit. Exact operation accounting across the
  scenarios: 180 + 180 + 165 = 525 of the suite's 600-op budget.
  **60/60 Miniflare tests green** (53 regression CF-1..CF-5 + 7
  CF-6); typecheck green; `wrangler deploy --dry-run` validates the
  queue bindings.

Named CF-6 limits/degradations:

- **24 h retention is a hard loss window**: Queues retain a message
  for at most 24 hours on the Free plan. A delivery still queued
  when retention expires is dropped by the platform; its
  `push_deliveries` row stays `queued`/`failed` forever — visible,
  never delivered. Concretely: a push-service outage (or a stalled
  consumer) longer than 24 h loses the deliveries queued during it;
  the CF-3 claim markers prevent duplicates, not loss. There is no
  re-drive in this slice — an operator re-drive would be a future,
  explicit action on unsettled rows.
- The operation budget counts the standard delivery (3 ops per
  message) at produce time; redeliveries spend additional read
  operations from the platform quota that the D1 counter does not
  reserve — that is exactly what the 10% margin is for, and it is a
  model of the quota, not a meter of it.
- Queue delivery is at-least-once: a redelivery racing a settlement
  is acked idempotently (settled rows are terminal), so a
  subscription can in principle receive a duplicate push if the
  platform redelivers after a successful send whose settlement was
  lost — the same caveat class as any queue-based push fan-out;
  the claim markers still bound it to one fan-out per event.
- Registry-only sources remain as after CF-5. Next step by value:
  an audit of the whole CF edition, or deployment once the owner
  creates the Cloudflare account (real D1 id, domain, VAPID and
  Wikimedia contact are the operator inputs still outstanding).

## 11. Whole-edition audit (CF-1..CF-6 as one system, 2026-12-15)

The slices were built incrementally; this audit re-verified them as
ONE system, from code and tests, not from the slice reports.
Baseline before fixes: **60/60 Miniflare tests green**. After fixes
and new audit tests: **71/71 green**, typecheck green,
`wrangler deploy --dry-run` green (APP_VERSION 0.6.1-cf6).
11 new tests: 1 subscription-isolation test in the CF-3 block and a
10-test `CF audit (whole edition)` block at the end of
`test/worker.test.ts`.

### Findings fixed (with tests)

- **HIGH — SSRF: IPv4-mapped IPv6 bypass.** The URL parser
  normalizes `[::ffff:127.0.0.1]` to the hex form
  `[::ffff:7f00:1]`; the guard only decoded the dotted form, so
  every mapped private address passed. The guard now decodes both
  forms numerically, and evaluates link-local/ULA ranges numerically
  (fe80::/10, fc00::/7) instead of by string prefix (fe90::/febf::
  slipped through). IPv4 shorthand spellings (hex/octal/integer,
  `127.1`) were already caught via parser normalization — now
  locked by tests. A public mapped address (`[::ffff:808:808]` =
  8.8.8.8) is still allowed.
- **HIGH — SSRF: redirect hops skipped the guard in provider
  mode.** With `skipSsrf` (operator-configured provider base), the
  redirect chain was followed unguarded. Now only the first URL is
  trusted; every redirect target passes `assertPublicUrl`. Proven
  by a fixture 302 to `169.254.169.254` being refused.
- **HIGH — audit append was not atomic.** The entry INSERT and the
  chain-head UPSERT were separate statements; a failure between
  them wedged the chain permanently (stale head → every later
  append collided on UNIQUE(prev_hash)). Both now go in one
  `db.batch()` (a D1 transaction).
- **MEDIUM — audit append starved under parallel writers.** At 40
  parallel appends, tail writers exhausted the 10-attempt retry
  budget (honest UNIQUE rejections — the chain never forked and
  never lost a committed entry, but a caller like the queue
  consumer would turn the throw into a redelivery). Retry budget
  is now 30 attempts with decorrelated jittered backoff; the audit
  test drives 40 parallel direct appends plus 12 parallel HTTP
  creates: zero rejections, chain verifies.
- **MEDIUM — cron invocation could exceed the subrequest limit,
  silently.** The old comment claimed 20 targets fit in 50
  subrequests; composite adapters break that (GitHub 3 fetches,
  Sejm 2). The cron now has an explicit fetch budget
  (40/invocation, per-type cost) and deferred targets are counted
  in the run result, written to the cron audit entry and logged —
  previously targets past the limit were skipped with no record.
  Test: 15 composite GitHub targets → 13 processed, 2 deferred.
- **MEDIUM — error responses leaked internals.** Non-HttpError
  exceptions returned their raw message (D1/SQLite text) in the
  API body, and unauthenticated `/readyz` returned error detail.
  Both now return a generic body; details stay in server logs.
- **MEDIUM — push subscriptions accepted undeliverable
  endpoints.** Creation validated shape only; in a production
  config (private targets disallowed) a private/loopback endpoint
  was stored and then failed on every send forever. Creation now
  runs the same `assertPublicUrl` guard as the sender (400 at
  creation). Proven on a fresh instance without the fixture flag.
- **MEDIUM — queue producer mis-settled partial failures.** If a
  later `sendBatch` chunk threw, the producer released the WHOLE
  ops reservation and marked ALL deliveries of the event
  `failed` — including chunks already enqueued, which the consumer
  then delivered anyway (state lied, budget under-counted). It now
  settles only the un-enqueued deliveries and releases only their
  ops. Test: 101 subscriptions, second chunk fails → 100 `queued`,
  1 `failed`, reservation exactly 300 ops.
- **LOW — consumer org check (defense in depth).** The queue
  consumer now verifies the subscription's organization matches
  the delivery's before sending; a mismatch settles the delivery
  `dead` with an audit entry and sends nothing. Test included.

### Verified sound (evidence, no fix needed)

- **Route inventory / auth:** every route except `/healthz` and
  `/readyz` requires an API key; scope checks verified by test on
  the post-CF-1 surfaces (missions, usage, push, deliveries, audit
  verify) with a `watch:read`-only key (403s), plus revoked (CF-1
  tests) and expired (new test) keys → 401. Keys are looked up by
  SHA-256 hash; raw keys never stored or compared.
- **No secret leakage in responses:** subscription and delivery
  payloads expose `endpoint_host` only; tests assert the raw
  `p256dh`/`auth` material, key hashes and full endpoint paths
  never appear in list responses.
- **Organization isolation matrix:** watch get/snapshots/pause/
  check/delete cross-key → 404; alerts lists disjoint across
  organizations; subscriptions list/delete/unsubscribe cross-key
  are honest no-ops; missions/deliveries isolation from CF-2/CF-6
  tests still green.
- **Migrations from zero:** a fresh Miniflare instance applying
  0001→0007 in filename order yields the complete schema
  (`/readyz` 200, 14 tables) and an empty audit chain that
  verifies. Production applies them via `wrangler d1 migrations`,
  which tracks applied migrations itself.
- **Configuration:** every binding used in code exists in
  `wrangler.toml` (D1, rate-limit Durable Object, Workflow, Queue
  + DLQ, vars); no secret value in the toml or the repo (VAPID key
  material and provider tokens are Worker secrets / env only);
  dry-run validates all bindings.
- **Failure semantics:** D1 error mid-fan-out settles per-chunk
  (above); queue is at-least-once — a consumer crash after send
  but before settle can duplicate one push, bounded by the
  per-event claim markers and terminal-state acking; Workflow
  step persistence is platform-managed and mission side effects
  are keyed by the step state machine + create idempotency.

### Capacity of the edition (arithmetic from code, Free plan)

Per-operation D1 write cost (statements; the 100k rows-written/day
quota also counts index entries, so treat these as lower bounds):

| Operation | D1 writes | Notes |
|---|---|---|
| Watch check, no change | 3 (GitHub 5) | snapshot + target + health upsert; GitHub adds 2 for the hourly budget reservation |
| Watch check, changed | 6 (GitHub 8) + fan-out | + alert insert, audit append (2 rows), push claim |
| Audit append | 2 rows | entry + chain head, one batch = 1 query |
| Mission step | ~4 | step/mission updates + step-budget counter; transitions add audit |
| Push delivery (queue mode) | 2 | delivery insert + settle update; fan-out audit (2) is per event |

Daily envelope (100k D1 rows written/day is ONE shared pool —
snapshots, alerts, audit, deliveries, steps and counters all draw
from it; there is **no global governor**, each slice budgets only
itself: workflow steps 3000/day, queue ops 9000/day, GitHub
50 req/h):

| Resource | Ceiling on Free | Binding limit |
|---|---|---|
| Watch targets (≥60 min interval → ≤24 checks/day each) | ~1,300 arithmetic max if watch were the only writer; **≤ ~400 sustained** with half the write pool reserved for missions/push/audit | D1 writes/day |
| Cron fetches | ≤40 per invocation × 96 runs = ≤3,840/day | 50 subrequests/invocation (fetch budget 40 + push headroom) |
| Missions | ≤3,000 steps/day → e.g. 300 missions/day at 10 steps | code step budget (binds before D1 writes) |
| Push deliveries | ≤3,000/day (3 queue ops each of the 9,000 code budget) | queue ops budget; e.g. 100 subscriptions × 30 alerting events/day |
| Audit verify | full-chain scan: reads = chain length per call | operator-only; at 100k entries ≈ 100k rows read ≈ 2% of the 5M/day read quota per call |
| Storage | snapshots ≈ 24 rows/target/day (~0.3–1 KB each) | 500 MB per database: ~100 targets reach the cap in roughly a year — **no retention exists** |

**Top platform risk (unresolved, by design decision):** D1
documents **50 queries per Worker invocation** on Free, while
independent measurements (Dec 2026) show enforcement at 1,000 and
`db.batch()` counting as one query. A full cron invocation is
~160 queries (20 targets × ~8). If Cloudflare ever enforces the
documented 50, cron processing must be split (≤5 targets per
invocation, more frequent triggers) — the test deploy should run
with a handful of targets first and observe. All other
per-invocation limits (50 subrequests, 10 ms CPU) are respected
by construction: the heaviest CPU path is one push encryption
(WebCrypto, sub-ms) per send, and the audit append is O(1) —
only the on-demand verify is O(n).

### Deferred decisions (not fixed — owner's call)

1. Global D1 write governor / alerting across slices (today each
   slice budgets only itself against the shared 100k/day pool).
2. Retention for snapshots and audit rows (500 MB/database cap;
   see storage row above).
3. Cron splitting if the documented 50 D1 queries/invocation is
   ever enforced (see top platform risk).
4. Pagination beyond 100 rows for watch/missions/alerts lists
   (deliveries already paginate).

### Verdict

**GO for a test deploy** once the owner creates the Cloudflare
account and supplies the outstanding operator inputs (real D1
`database_id`, domain, VAPID secrets, a real Wikimedia contact in
the User-Agent). Start with a few watch targets and observe the
D1 queries-per-invocation behavior before scaling targets.
Production-grade operation additionally wants decisions 1–2
above. No push of this audit was made; it lands with the next
approved snapshot.

## 12. What CF-7 built (the self-learning agent pyramid, 2026-12-15)

Design: `docs/CF7_PYRAMID_DESIGN.md` — an inventory of SALDO's
collective (21 agents, GUARDIAN/RED TEAM/PCAFE, scorecards) against
RADAR's monolith (22 Zod contracts, tier pyramid, Failure Memory),
a per-capability matrix, and CF-7 as the union of both plus named
improvements. Migration D1 `0008_pyramid.sql`; APP_VERSION
0.7.0-cf7; **85/85 Miniflare v5 tests green** (71 regression from
CF-1..CF-6 + the audit, 14 new), typecheck green, `wrangler deploy
--dry-run` green. No push, no deploy.

### Contracts (7b) — `src/agents.ts`

21 contracts = the union of both parents' fields (RADAR's
machine-validated shape, closed permission/tool lists, forbidden
permissions, success criteria + SALDO's input/output kinds,
`own-organization-only` data scope, typed evidence kinds,
errorPolicy, `canExecute`). Composition: **12 workers / 6
supervisors / 3 coordinators** (ORCHESTRATOR, PLANNER, CRITIC). The
monolith's 22nd contract, SECURITY, is not an agent here — it is
the deterministic layer-0 policy gate (design §4.2). `canExecute`
is **always false** in this edition and the validator rejects
`canExecute: true`. Contracts are code (source of truth) and are
registered as versioned rows in `agent_contracts` (INSERT OR
IGNORE — a change is a new version, never an edit).

### Failure Memory (7a) — `src/learning.ts`

A 1:1 port of the monolith's learning core (fingerprint,
sanitization, anti-repeat) onto D1/WebCrypto; the test suite pins
the port with a determinism vector. Every failed step attempt and
every model failure is recorded with a deterministic fingerprint,
deduplicated per organization. **Anti-repeat**: a strategy with
≥2 failed attempts in the same error class is not executed again
until a human records a retry justification
(`POST /v1/failures/:id/justify`, ≥10 chars of what changed);
SECURITY is exempt — learning never suppresses security work. The
gate runs in the mission engine BEFORE step-budget consumption, so
a blocked attempt costs no Workflow step.

### Model plane (7b) — `src/models.ts`

One adapter interface, two tracks:

- **workers-ai** (free platform track): the `AI` binding, tier
  mapped to the three Llama 3.1 8B variants (worker
  `llama-3.1-8b-instruct-fp8-fast`, supervisor `-fp8`, coordinator
  full). Status: **`unverified_live`** — Miniflare has no Workers
  AI, so the suite runs a deterministic fake adapter behind the
  SAME interface (`CF_TEST_MODE=1`, tests only); the production
  binding code is complete, and no live call has ever been observed
  from this edition. The ledger and API say so in those words.
- **meta-muse** (paid track): mirrors the monolith — unconfigured
  without `META_MODEL_API_KEY` (owner decision 2026-12-14: key
  later), Contributor models blocked globally in code (they train
  on content), paid budget 0 USD by default = every paid call
  `blocked_policy`.

Gates around every call, in order: configured → Failure Memory
anti-repeat for the (provider, model) pair → per-organization model
policy (seeded defaults: workers-ai approved for public data only,
**nothing approved for confidential data**; confidential requires an
approved row with a DPA reference) → **neuron budget** → the call.
Budgets: the 10,000 Neurons/day account pool split worker 50% /
supervisor 30% / coordinator 15% / reserve 5% (`ai_budget_days`,
account-global like the step budget); the reserve serves only the
coordinator and only for verification/escalation. Reservation is a
conditional UPDATE before the call, settled with real usage after.
The ledger (`model_calls`) stores counts and the prompt's SHA-256
hash only — never prompt content. **Producer != verifier** is
enforced: verification runs on a different model strictly above
the producer tier; coordinator output has no higher tier, so the
deterministic VERIFY module is its verifier (named ceiling, as in
the monolith). A rejected verification records a
`validation_rejected` model failure and escalates the producer
once; provider failures escalate tier by tier (worker →
supervisor → coordinator), each escalation a Failure Memory
attempt.

### Missions with the pyramid (7c)

Steps carry their agent and tier (`mission_steps.agent_tier`,
`model_provider`, `model_id`). A local step with `input.use_model`
goes through the gated model path; provider steps are unchanged.
**Findings are the one result semantics** (`findings` table):
provider results, step errors, drafts, model outputs and blocks,
and the CEO synthesis all land as findings with typed evidence and
a rule `dedupe_key` — `UNIQUE(org, mission, dedupe_key)` is the
deduplication mechanism. VERIFY (deterministic module) verifies
findings against step outputs and records finding experiences;
REPORT composes the report FROM findings when they exist; MEMORY
reports findings as the mission's typed memory.

**GUARDIAN + execution tokens** (`src/guardian.ts`): approving an
external draft first runs the deterministic GUARDIAN over the
frozen package (the step's input — the draft is a deterministic
function of it): typed checks `evidence_complete`,
`duplicate_package`, `budget` (warn), `package_frozen`. A `block`
refuses the approval (409 `guardian_blocked`); the verdict is
stored on the step either way. On approval the engine issues a
**one-time PCAFE execution token** (TTL 5 min) bound to the
SHA-256 of the frozen package; only the token's hash is stored.
Consuming it (`POST /v1/execution-tokens/consume`) requires
presenting the package — a hash mismatch, a second use, or an
expired token fails closed. Nothing is ever sent: the token proves
the binding for a send path this edition deliberately does not
have.

**needs_reconciliation**: an upstream HTTP 409 is classified
`ambiguous_result` (the action may or may not have happened);
step and mission park in `needs_reconciliation` and are NEVER
retried blindly — a human resolves via
`POST /v1/missions/:id/reconcile` (`requeue` = one deliberate
retry, `fail` = dead + mission failed).

### Learning and CEO (7d) — `src/learning.ts`, `src/findings.ts`

- **Proposal cycle** in D1: proposed → reviewed → tested →
  approved → deployed → monitored → rolled_back (+ rejected), with
  the design's evidence gates: ≥3 evidence items to be reviewed; a
  shadow backtest (on the organization's decided findings) before
  `tested`; approval requires a passing backtest AND an explicit
  `acknowledge_error_cost` when the strategy's agent has refuted
  critical findings. Forbidden scopes (union of both parents:
  security, permissions, tax-rules, pricing, providers,
  external-data-sharing, irreversible-finance, budgets, approvals,
  model-policies) are stored as rejected with the reason. Deploy =
  a new `strategy_versions` row becomes active (versioning, never
  an in-place edit); rollback reactivates the previous version.
- **Scorecards** (LEARNING): findings verified/rejected, experience
  confirmed/refuted rates, drift, and CF-7's addition — **error
  cost** (refuted critical findings). Below the sample floor the
  honest value is `insufficient_data`, never a number.
- **Forgetting**: active strategies unused for 90 days go `stale`
  in the cron sweep and stop influencing priorities.
- **CEO mode** (ORCHESTRATOR synthesis step): dedupe count,
  conflict detection (same finding family, different severities →
  `conflicted`), Top 3 by severity with the bounded (±15)
  experience adjustment — a critical finding is never lowered —
  and a decision package naming the active strategy versions it
  ran under.

### API additions

`GET /v1/agents`, `GET /v1/agents/:id` (scope `agents:read`);
`GET /v1/findings` (`missions:read`); `GET /v1/failures`,
`GET /v1/failures/:id`, `POST /v1/failures/:id/justify`
(`learning:read`/`learning:write`); `GET|POST
/v1/learning/proposals`, `POST /v1/learning/proposals/:id/backtest`,
`POST /v1/learning/proposals/:id/transition`,
`GET /v1/learning/scorecards`; `GET /v1/ai/usage` (`ai:read`) —
per-tier neuron budgets vs reserved/used plus today's call counts,
with both tracks' honest statuses; `POST
/v1/execution-tokens/consume` (`missions:approve`);
`POST /v1/missions/:id/reconcile` (`missions:approve`).

### Deviations from the design (with reasons)

1. **21 contracts, not 22** (§4.8's test sketch says 22): the
   tasking and §4.2 fix the composition at 12/6/3 = 21, with
   SECURITY as the layer-0 gate rather than an agent.
2. **Coordinator per-call neuron cap 1400, not 2400**: the
   coordinator tier budget is 15% of 10,000 = 1,500 neurons; a
   2,400 cap would make every coordinator call unreservable.
3. **Execution-token TTL 5 min** (the migration sketch's SALDO
   parity), and the token is returned once in the approval
   response (the sketch's comment said it never leaves the server;
   the consume-by-package-hash proof needs a bearer artifact, and
   only its hash is stored).
4. **Backtest material** is the organization's decided findings
   (the CF edition has no separate regression-case store); with no
   decided findings the verdict is honestly `insufficient_data`
   and the approve gate stays shut.

### Verdict

**CF-7 GO (code)** — the pyramid is complete and proven on the
fake adapter and the deterministic paths. **Live Workers AI is
unverified by construction** until the owner's test deploy: the
first real `AI` binding call, real neuron metering vs the pricing
table, and the meta-muse track (key + budget are the owner's)
remain open. Next step: push the whole pending snapshot (CF audit
+ CF-7) on the owner's approval, then the test deploy from §11.

## 13. What CF-8 built (the Brain: egress fortress, Brain API, FORECAST, people, 2026-12-15)

Design: `docs/CF8_BRAIN_DESIGN.md`; the owner's directive: the CF
edition becomes the brain for all of the owner's applications over
one API, safely — data is not forwarded anywhere, the brain learns
from errors and about people, and (added by the owner during the
build order) it predicts consequences and probabilities before
acting. Built locally as one increment (8a+8b+8c), migrations
0009–0011, APP_VERSION 0.8.0-cf8. Verification: **102/102 Miniflare
tests** (85/85 regression CF-1..CF-7 + audit, 17 new CF-8),
typecheck green, `wrangler deploy --dry-run` green. No push, no
deploy.

### 8a Egress Fortress (migration 0009)

`src/egress.ts` is the ONLY module that calls the global `fetch()`.
It exposes typed operations, never a general HTTP client:

- `fetchSourceRead` — GET-only, body-less reads. Destinations come
  from a registry in code: each provider destination pins the exact
  host of its operator-configured base URL (Wikipedia's default
  template is the one suffix rule, `*.wikipedia.org`); `web-page` /
  `rss-feed` are the dynamic WATCH targets and pass the full SSRF
  guard on every hop; `operator-base` is the legacy provider mode
  (trusted first URL, guarded redirect hops — the CF audit area-5
  behaviour, preserved). Caller headers are allowlisted (`Accept`,
  `User-Agent`, `X-GitHub-Api-Version`); Authorization/cookies are
  refused before the network. The GitHub token is injected by the
  gateway itself, after the exact-host check (credential profile).
- `callModel` / `callWorkersAiBinding` — model exits. The caller
  names a provider + exact model from the egress registry (Meta
  Model API host `api.meta.ai`; the three Workers AI model ids) and
  must present a **fresh policy decision** (`model_policy_decisions`,
  5-minute TTL, organization+provider+model bound) minted by the
  CF-7 policy gate; the gateway re-validates it before connecting.
  The only payload shape is `ModelTaskPayload`
  (`buildModelTaskPayload`): a closed field set with NO field for a
  person, profile, facts, preferences, interaction history,
  organizational memory or secrets; unknown fields are refused, and
  a deterministic identifier scan (e-mail, PESEL with checksum,
  credential-shaped tokens) refuses task text carrying identifiers.
- `deliverWebPush` — the endpoint is loaded from D1 by
  subscription id + organization; a caller can never supply or
  substitute an endpoint. `src/push.ts` keeps the RFC 8291/8292
  crypto and payload policy and routes its single send through the
  gateway; `sendWebPush` (subscription id + event type only) is the
  typed operation on top.

Every operation writes its hash-chained audit entry BEFORE
connecting (fail closed: no audit, no connection) and settles an
`egress_events` row with host, class, method, byte counts, status
and latency — never a URL query, body, prompt, secret or full push
endpoint. Denials write `egress.blocked` first, then throw. All
WATCH providers, both model adapters and the push sender were
refactored onto the gateway; CF-7's `runModelStep` now builds the
payload and the policy decision inside its gate flow, and refuses
person-linked tasks on the external HTTP track
(`blocked_person_context_external_model`).

Proof tests: a mission/provider read to an unregistered host is
denied BEFORE connecting (blocked audit + egress event exist, the
fixture upstream is untouched, the trail contains no query); a
provider read through the gateway settles a completed egress event;
the payload constructor refuses person-shaped fields and identifier
text; the model gateway refuses a call with no/stale policy
decision and completes+audit one with a fresh decision and a fake
binding; a cross-organization push subscription id sends nothing.
The static scan test walks every `src/*.ts` file and fails on any
`fetch(`/WebSocket/EventSource/XHR/sendBeacon outside egress.ts,
and on any runtime dependency in package.json (there are none —
nothing can phone home).

### 8b Brain Core (migration 0010)

Tenant model per the design's recommendation: the ORGANIZATION is
the data boundary; `brain_applications` are actors inside it and a
key belongs to exactly one application (`api_keys.application_id`,
migration 0009; pre-CF-8 keys attach lazily to a per-organization
`legacy` application without gaining Brain scopes). A disabled
application refuses its keys on every Brain route. There are no
webhooks and no callbacks — applications poll.

- `POST /v1/brain/tasks` (`brain:tasks:write`, Idempotency-Key per
  key) creates a CF-2/CF-7 mission from a registered template and
  returns the `radar-brain/1` envelope with provenance;
  `GET /v1/brain/tasks[/:id]` (`brain:tasks:read`) returns status,
  steps, findings and the verification status — a result without
  verified findings is never labelled verified. Foreign tasks are
  404. Per-application daily task limits are enforced before a
  mission is created.
- **FORECAST** (owner directive): before the executor starts, the
  brain writes a forecast for the task — outcome probabilities
  (success/partial/failure) from the organization's own settled
  history for that task type (Laplace-smoothed; a declared prior
  before any history), predicted consequences per outcome, and
  risks drawn from Failure Memory. The forecast is FROZEN:
  migration 0010 triggers abort any UPDATE of the prediction
  columns, and its SHA-256 hash is audited. Until a task type has
  10 settled forecasts, `calibration_status` is
  `insufficient_data` and every forecast carries that label.
- `POST /v1/brain/feedback` (`brain:feedback:write`, idempotent)
  records the real outcome: it settles the frozen forecast with a
  deterministic **Brier score**, records an experience, and on
  failure a Failure Memory entry — it never changes a strategy,
  policy or budget (the CF-7 learning gates still decide).
  `person_updates` in feedback are validated against the people
  rules before anything is recorded.
  `GET /v1/brain/forecast/accuracy` reports settled counts and mean
  Brier per task type with the same calibration honesty.
- `GET|POST /v1/brain/memory` (`brain:memory:read/write`):
  organizational memory with provenance. Only an explicit statement
  activates a memory directly; everything else stays a `proposed`
  record that does not influence decisions. Versioning supersedes
  the current row (partial unique index on current rows).

### 8c People & decisions (migration 0011)

`persons`, `person_external_ids`, `person_aliases`, `person_facts`,
`person_preferences`, `person_interactions` — all organization-
scoped, every fact with provenance and a per-source confidence cap
(correction 1.00, explicit statement 0.95, application event 0.80,
import 0.70, mission outcome 0.65, feedback 0.60, inference 0.49);
exceeding a cap is a 422, not a clamp. Inference is always a
candidate with a review date and never supersedes; explicit
statements and corrections supersede. Sensitive categories exist
only from an explicit source, are hidden from applications without
`people_sensitive_access`, and sensitive reads are audited.
Corrections additionally require the application's
`can_assert_user_corrections` capability. Export is generated in
the response and accounted by record counts only. Deletion is a
hard delete of the person and all child rows, scrubs Brain task
person-links, and leaves only HMAC tombstones
(`person_deletion_tombstones`, 365-day suppression) so a silent
re-import of the same external reference is refused (409).
`POST /v1/brain/decide` (`brain:decide:write`) serves only the
registered decision types (`task_route`, `fact_precedence`,
`memory_retrieval`, `notification_priority`) with deterministic
rules, rationale codes, an abstain path and a stored trace — a
decision executes nothing.

### Deviations from the design (with reasons)

1. **Static scan instead of a TypeScript-AST scan** (§1.8): the
   repo's TypeScript 7 native package exposes no compiler API to
   Node (`require('typescript')` returns a version stub), so the
   test scans comment/string-stripped sources for every forbidden
   call shape. Same failure mode (any direct network call outside
   egress.ts fails the suite), weaker parser — named, not hidden.
2. **Push split**: the typed `sendWebPush` operation lives in
   `src/push.ts` (it needs the RFC crypto), while the network exit
   (`deliverWebPush`) is in the gateway. No fetch exists outside
   egress.ts either way.
3. **Egress audit skip without D1**: hand-built unit-test envs
   without a DB binding (the CF audit SSRF test) cannot record
   egress; the gateway then skips the audit write instead of
   crashing. Production always binds D1.
4. **Active preferences only from explicit sources** (§2.3 allows
   inferred preferences after repeated observations): a single API
   call must not manufacture one, so non-explicit preference writes
   are a 422; inferred preferences remain a learning-cycle product.
5. **Brain memory table** carries a `proposed` status and a partial
   unique index on current rows (the design sketch's plain UNIQUE
   would have made versioning impossible).
6. **Policy decisions are gateway re-validated** via the new
   `model_policy_decisions` table rather than a stateless token —
   a decision is organization/provider/model-bound and expires in
   5 minutes.

### Verdict

**CF-8 GO (code)** — the egress fortress, Brain API, FORECAST,
people and decisions are built and proven in Miniflare. Honest
statuses unchanged: **Workers AI remains `unverified_live`** (the
gateway path is exercised against a fake binding implementing the
same interface; the first live call still waits for the owner's
test deploy), the meta-muse track remains `unconfigured` (no key,
paid budget 0 USD), and no Brain client application exists yet —
the API is proven by tests, not by a consuming app. Next step:
push (CF audit + CF-7 + CF-8) on the owner's approval, then the
test deploy, then CF-9 (DREAMS + Mission Control) per the owner's
queue.

## 14. What CF-11 built (CORE — the talking assistant joined into this application, 2026-12-15)

Owner correction 2026-12-15 01:53 CET: CORE is **not** a separate
project. The earlier standalone build in `~/workspace/core` was
cancelled before completion and is ignored; CF-11 builds CORE as a
layer of THIS application — the same Worker, the same D1 database,
the same API keys, scopes and organizations as CF-1..CF-8. The
product name in the UI and in the system prompts is exclusively
**CORE** (the master prompt's rule); internally the code stays in
the CF edition.

### Sessions: CoreBrainDO + named D1 fallback

`src/do/CoreBrainDO.ts` — one SQLite-backed Durable Object per
conversation session (wrangler migration tag `v2`). The object
holds the live session: meta (organization, application, mode,
generation counters) and the turn log, mirrored turn-by-turn into
D1 `core_turns` because the queue consumer, the PWA and the audit
read D1. The Worker authenticates the API key and resolves the
organization/application (via the CF-8 `requireBrain`, scopes
`core:read`/`core:write`) before any call reaches the object; the
object's meta row pins the session to that organization and refuses
mismatches. When the `CORE_BRAIN` binding is absent, the same
domain functions in `src/core.ts` serve sessions from D1 state and
every response names it (`session_engine: 'd1_fallback'`) — the
edition's named-degradation rule, never a silent fallback.

**Barge-in.** A turn runs under a generation number. `POST
/v1/core/sessions/:id/barge-in` records the current generation as
cancelled in the object's storage; the turn polls the flag while
the model works (the router accepts an `isCancelled` hook) and
checks it again before appending its answer. A cancelled
generation's answer is discarded — it never enters the history in
the DO or in D1. This relies on a real Durable Object property:
handlers interleave at awaits (the reason input gates exist), so
the barge-in request is served while the turn waits on the
provider. Proven in Miniflare: a ~900 ms fixture generation
interrupted at ~250 ms ends `interrupted`, no assistant turn
exists for it, and the next turn completes normally.

### The conversational model chain (failover)

`src/core-models.ts` is a second consumer of the CF-7 policy gate
and the CF-8 egress fortress — not a second fortress. Chain order:
the caller's preferred provider, then **Groq → Mistral → Gemini →
Workers AI**. Failover on 429, 5xx, timeout, network failure and
`unconfigured` (missing key); our own payload refusals (identifier
scan hits: e-mail, PESEL with valid checksum, credential-shaped
tokens) abort the turn instead, because the next provider would
refuse them too. Every attempt is listed in the turn response and
ledgered in `model_calls` (hashes and counts only), and the answer
names the provider/model that served the turn. Policies are the
same D1 `model_policies` rows the pyramid uses, seeded per
organization: public data approved for the registered chat models,
confidential approved for nothing. Provider facts were verified
against public documentation on 2026-12-15: Groq
(`POST /openai/v1/chat/completions`, Bearer; models
`llama-3.3-70b-versatile`, `llama-3.1-8b-instant`), Mistral
(`POST /v1/chat/completions`, Bearer; `mistral-small-latest`,
`mistral-large-latest`), Gemini
(`POST /v1beta/models/{model}:generateContent`, key in the
`x-goog-api-key` header, never in the URL; `gemini-2.5-flash`).
Workers AI reuses the CF-7 binding path and stays
`unverified_live`. Proof: the suite points Groq/Mistral at a local
fixture through the egress registry's operator base overrides — a
fixture HTTP 429 on Groq makes Mistral serve the turn, with the
attempt list recording `groq failed 429 → mistral ok`, and the
fixture observing `Authorization: Bearer <key>` injected by the
gateway after the exact-host check.

### How `callIntegration` reconciles the registry with the fortress

CF-8's fortress had three egress classes and no general HTTP.
CF-11 adds a fourth class, `integration_call` (migration 0012
rebuilds `egress_events` to admit it, copying every row), under
rules that keep the fortress property — *the caller can never name
a URL*:

- the caller passes an **integration id**; the gateway loads the
  row from D1 by id + organization. Rows are created only by the
  organization owner's own API keys (`POST /v1/core/integrations`)
  — the registry is the owner's recorded decision, exactly like a
  push subscription row is for `web_push`;
- the method is the registered one; the endpoint passes the same
  `assertPublicUrl` SSRF guard as every dynamic target (https, no
  private/metadata addresses; the local-test override behaves as
  elsewhere); no redirects are followed (a redirect would leave
  the registered endpoint);
- auth is the **value of the Worker secret whose NAME is
  registered** (`auth_secret_name`, validated as an uppercase
  secret name). Raw header values are refused at registration
  (400) — secret values exist only inside the gateway at call
  time, injected after the URL check as `Authorization: Bearer`;
- the audit entry is written **before** connecting (fail closed),
  and blocked attempts are audited too — the suite proves an
  unregistered id and a metadata-address endpoint are refused
  before any connection, with the block in `egress_events`;
- parameters are validated against the registered JSON Schema
  (deterministic subset validator in `src/core.ts`) **before** any
  call: a schema failure is a 400 and the fixture's call counter
  proves the endpoint was never contacted.

Execution modes (master prompt §2): synchronous with a hard
timeout (registered `timeout_ms`, clamped 250–30 000 ms; timeouts
settle the `core_tool_calls` row as `timeout`), or
`async_queue_after` → the row is queued and a `core-events-queue`
message carries it. Each integration carries a `filler_phrase`
("Momencik, już sprawdzam..."), returned in the turn response when
a turn invokes the tool; the tool's result joins the conversation
as a tool turn before the model answers. A turn invokes a tool
**explicitly** (`tool_call` in the turn request): model-driven
function-calling across four providers is deliberately NOT in
this slice — named here so nobody mistakes the registry for
autonomous tool choice.

### Minutes and CORE agents

Migration 0012: `core_agents`, `core_minutes_ledger`,
`core_sessions`, `core_turns`, `core_integrations`,
`core_tool_calls`, `core_events_outbox`. Price logic in code
(`src/core.ts`): one CORE agent = **99 PLN gross/month** with a
**300-minute** package; the balance is derived (active agents ×
300 − ledger charges), checked **before** a session starts and
**before every turn**; exhaustion is a hard **402**
(`minutes_exhausted`) whose message carries the buy-more offer.
Session end charges the real duration rounded up to whole
minutes, exactly once (idempotent end + a unique ledger index per
session). Buying an agent (`POST /v1/core/agents`) raises the
limit immediately; the payment itself does not exist in this
system — the row and the response say `payment_unconfigured` with
manual activation. Nothing pretends a Stripe charge happened.

### Summaries: session → memory (never the reverse)

Session end emits a `session_summary` event on the new
**core-events-queue**. Why a second queue next to `radar-push`:
push messages are delivery capabilities settled on
`push_deliveries`; CORE events settle on `core_sessions` /
`core_tool_calls` — different domains, different settlement
(`src/corequeue.ts`), with its own DLQ. Without the queue binding,
events land in `core_events_outbox` and the summary is processed
**inline by the same consumer code**, named in the response
(`summary_mode: 'inline_fallback'`). The consumer extracts ONLY
explicit user statements — lines the user marked `Zapamiętaj:` /
`Ustaliliśmy:` — from the **user's** turns into `brain_memories`
(kind `session_fact`, provenance `session_summary`, status
`active`). Assistant text is never a memory source. The CF-8 rule
stands in full: memory has no channel into a model prompt; the
flow is one-way, session → memory.

### Voice

Server STT is real where verified: `src/voice.ts` implements the
`VoiceProvider` interface with a Groq Whisper adapter
(`POST /openai/v1/audio/transcriptions`, multipart, model
`whisper-large-v3-turbo` — endpoint and models verified in Groq's
public Speech-to-Text documentation 2026-12-15), called through
the egress gateway (`transcribeAudio`). Without `GROQ_API_KEY` it
returns `unconfigured` and the API answers 503 with the named
browser fallback. Server TTS is **not wired**: no provider
endpoint was verified for Polish output, so the interface reports
`unconfigured` and speech output is the browser's Web Speech
synthesis (pl-PL) in the PWA, labelled as browser voice.

### PWA

The CORE PWA is served by the Worker from `src/coreweb.ts`
(embedded assets: shell HTML, manifest, service worker, icon) at
`GET /`. Deviation from the master prompt's `public/` layout,
named: this edition's wrangler.toml has no assets binding and the
test harness builds a single esbuild module — embedding keeps the
PWA versioned with the Worker code that serves its API, deploys
as one unit, and is provable in Miniflare (`GET /` returns the
shell). Views (Polish, dark pro-tool): conversation (text + Web
Speech pl-PL recognition/synthesis, barge-in button, live
provider/model badge, filler display), counter (agents, n × 99
PLN gross, minutes bar), integrations (list + registration form),
memory & logs (`brain_memories`, `core_tool_calls`), settings
(API key in the browser's localStorage only — never baked into
the shell).

### The CORE system prompt (in code)

`buildCoreSystemPrompt(mode)` in `src/core-models.ts`: Polish,
natural, concrete; voice mode = 1–3 sentences, no lists read
aloud; a missing critical parameter produces exactly ONE concrete
question; no invented data or confirmations. The prompt
construction is unit-tested per mode.

### Tests and the one regression fix

122/122 Miniflare tests green: the 102-test regression
(CF-1..CF-8 + audit) plus 20 CF-11 tests (PWA shell, prompt per
mode, schema validator, fact extraction, 402/purchase/balance,
provider status honesty, DO turn with gateway-injected key,
429 failover on the wire, barge-in discarding a generation,
idempotent minute charging, registry + schema-before-call +
filler, in-turn tool invocation, secret-name-only registration,
egress blocks before connecting, timeout settlement, async queue
execution, summary → memory with provenance, inline fallback,
Whisper transcription via fixture, cross-organization isolation).
Two pre-existing tests were updated by the slice itself: the
fresh-database audit test now expects 12 migration files, and the
egress static scan stays green because DO stubs are used through
their platform type (no inline `fetch(` type literals). One real
regression surfaced and was fixed in code, not in the test:
`appendAudit`'s retry budget (30 attempts) is marginal by
construction for the audit suite's 40 parallel writers — tail
writers starved under full-suite load (honest UNIQUE rejections;
the chain never forked and never lost a committed entry). CF-11
raises the budget to 80 attempts with a wider backoff cap; the
success path is unchanged and the audit test passes on the full
suite.

### Verdict

**CF-11 GO (code)** — CORE lives inside the CF edition: sessions,
failover chat, integrations behind the fortress, minutes, PWA.
Honest statuses: Groq/Mistral/Gemini are `unconfigured` without
the owner's secrets (the suite proves the wire against fixtures,
not against the live providers); Workers AI remains
`unverified_live`; server TTS `unconfigured` (browser voice is
the working output); payments `payment_unconfigured` (manual
activation, labelled). Next step: push on the owner's approval,
then the test deploy — the first live Groq/Mistral call and the
first live Workers AI call both wait for it.

## 15. What CF-9 built (DREAMS + Mission Control) and the full CORE PWA (2026-12-15)

Built strictly to `docs/CF9_DREAMS_MISSION_CONTROL_DESIGN.md`, in the
same application, APP_VERSION `0.12.0-cf9-pwa`. 135/135 Miniflare
tests (122 regression + 13 new), typecheck and
`wrangler deploy --dry-run` green. No push, no deploy.

### DREAMS — the nightly consolidation (`src/dreams.ts`)

- **Second Cron Trigger** `30 1 * * *` (wrangler.toml now has two
  triggers). Cloudflare cron expressions are UTC; the handler itself
  refuses to start outside the 01:00–05:00 Europe/Warsaw window
  (checked via `Intl` in the Warsaw zone), so the UTC trigger is a
  superset and the Warsaw gate is the real one. A run is idempotent
  per (organization, Warsaw date) — `dream_runs` UNIQUE constraint +
  ON CONFLICT DO NOTHING.
- **Chunking**: one `dream_chunk` message per (run, section) on the
  existing `core-events-queue` (consumed by `src/corequeue.ts`). When
  no queue binding exists (tests, minimal deploys) the dispatcher
  falls back to inline processing and NAMES the mode
  `inline_fallback` in its result — never silently.
- **Eight deterministic sections, zero models**: memory (contested
  rows, cross-kind subjects, identical-content duplicates), people
  (facts past `review_after` or older than per-category thresholds —
  for sensitive facts the proposal carries only ids + category,
  never the predicate or value), failures (clusters at
  occurrences ≥ 3 become `learning_candidate` proposals; below the
  threshold nothing is proposed), forecasts (calibration deviation
  vs the previous run, sample ≥ 5, deviation ≥ 0.25), budgets (CORE
  minutes, Workers AI neurons, workflow steps, queue ops at ≥ 80%),
  integrations (failed/timeout/blocked calls in 24 h + blocked
  egress), audit (rotating 200-seq segment of the hash chain,
  verified with the same algorithm as `src/db.ts`, cursor carried
  between runs), alerts (unread-alert digest into the brief only).
- **Caps are named, never silent**: per-section row cap (default
  200), per-section item cap (50), per-night organization cap (25),
  inline chunk cap (64). A capped section settles `truncated` and
  the run inherits `truncated`. A failing section settles `failed`
  (error class recorded) and the run still completes.
- **Acceptance gate**: DREAMS writes ONLY `dream_items` proposals.
  `POST /v1/dreams/items/:id/decide` records an audited decision
  (`dreams.item_decided`) and returns `executed: false` with an
  `execution_hint` naming the existing gated path (CF-7 learning
  cycle, memory/people APIs). Accepting a proposal executes nothing
  — proven by test (memory stays `contested` after accept).
  Proposals expire after 14 days (`expired`).
- **Morning brief**: `morning_briefs` per (org, date), body = counts
  and statuses only. Dispatch runs on the existing 15-minute cron:
  nothing before 07:00 Warsaw; without VAPID the brief is marked
  `push_unconfigured` and waits in the API/PWA; with VAPID it goes
  through the CF-3/CF-6 claim-then-fan-out as push event type
  `morning_brief` whose payload is a fully generic Polish sentence —
  no brief content, no memory content, no person data (proven by
  decrypting the wire payload in tests).
- Migration `0013_dreams.sql`: `dream_runs`, `dream_items`,
  `morning_briefs`, `pending_approvals`,
  `core_integrations.requires_approval`,
  `core_tool_calls.status += awaiting_approval`,
  `push_deliveries` accepts the `morning_brief` event kind/type.

### Pending approvals surface (`src/approvals.ts`)

One queue, two kinds, no duplicated state:
- `integration_call` — an integration registered with
  `requires_approval: true` parks its tool call as
  `awaiting_approval` and inserts a `pending_approvals` row.
  `POST /v1/approvals/:id/resolve` (alias `/api/approvals/:id/resolve`)
  with `approved` records the decision FIRST, then executes through
  the existing executor (sync or queued per `async_queue_after`);
  `rejected` marks the tool call `blocked`/`approval_rejected` and
  executes nothing (proven by fixture call counts in tests).
- `mission_step` — read-through from `mission_steps`
  (`waiting_approval`), never copied. Resolve delegates to the CF-2
  `decideApproval` + CF-7 GUARDIAN gate: the one-time PCAFE
  execution token is issued exactly as on the mission route, and
  the executor resumes the workflow (proven: token present in the
  response, external step drafted, `sent: false`).
- `GET /v1/approvals` (alias `/api/approvals`) merges both kinds
  into one DTO; everything is organization-scoped (cross-org = 404).

### Mission Control (`src/missioncontrol.ts`)

`GET /v1/mission-control` (scope `core:read`) — read-only
aggregation over existing tables only: pyramid tiers from the 21
CF-7 contracts (12/6/3) with open findings and missions in progress,
budgets (neurons / workflow steps / queue ops), forecast accuracy
(CF-8), egress fortress outcomes (24 h), CORE minutes balance,
sessions, integrations, pending approvals, DREAMS last run + latest
brief, watch targets/alerts and a named `push_status`. Every section
carries `has_data`; an organization without data gets named empty
sections, never invented numbers (proven by test).

### The CORE PWA, full form (`public/`)

- The PWA now lives in real files under `public/`:
  `index.html`, `app.js`, `style.css`, `manifest.json`, `sw.js`,
  `icon.svg`. `scripts/build-public.mjs` embeds them into the
  generated `src/public-assets.ts`; the Worker serves them from
  routes (`/`, `/core`, `/index.html`, `/app.js`, `/style.css`,
  `/manifest.json` + `/manifest.webmanifest` alias, `/sw.js`,
  `/icon.svg`). **Decision: Worker routes, not Workers Assets** —
  the Miniflare test harness builds the Worker as a single esbuild
  module and the local wrangler config has no assets binding;
  routes keep the exact public paths, pass dry-run and tests, and
  can be swapped for an Assets binding at deploy time without URL
  changes. The embedded `src/coreweb.ts` is deleted.
- `manifest.json`: name/short_name CORE, `display: standalone`,
  dark theme `#0b0e13`. Icons: the SVG icon is served; the PNG icon
  files remain local-only (the snapshot push accepts UTF-8 text
  only) — named here, not hidden.
- `sw.js` (cache `core-shell-v2`): cache-first for the app shell
  only; it explicitly skips `/v1/*`, `/api/*`, non-GET requests and
  WebSocket upgrades, and carries the push / notificationclick
  handlers (proven by content tests).
- Views (Polish, dark pro-tool, all on the real APIs): Command &
  Voice Centre (session chat, browser speech pl-PL, barge-in =
  `speechSynthesis.cancel()` + microphone stop + the CF-11
  `barge_in` session event, provider/model tag from the turn
  response, app_key and subject_key context selectors fed by
  `brain_applications` and the people model — they filter the
  integrations/memory views and prefill forms; the session API
  itself derives the application from the API key and the PWA does
  not pretend otherwise), Wake Lock during voice sessions with an
  honest fallback message where the API is unavailable, telephony
  status section reading `GET /v1/core/telephony` (registered
  telephony integrations + their real logged calls; without any —
  the named empty state `telephony_unconfigured`, nothing is
  faked), Mission Control, Approvals (the queue above), Agents &
  Minutes counter (n × 99 zł gross, 300 minutes per agent,
  `payment_unconfigured` labelled at manual activation), Integrations
  & Applications manager (incl. the `requires_approval` flag),
  Memory & logs (brain memories incl. session summaries, tool-call
  log), Dreams & brief (runs, proposals with accept/reject, latest
  brief with read marking), Settings (API key, push subscription).

### Honest statuses after CF-9

Telephony `telephony_unconfigured` until the owner registers a
telephony integration (a SIP bridge is an owner-side contract, not
code); server TTS `unconfigured` (browser synthesis is the working
voice out); payments `payment_unconfigured`; Workers AI
`unverified_live`; Groq/Mistral/Gemini chat + Groq Whisper STT wired
through the egress gateway, live-unverified until the owner's
secrets exist. Next: push on the owner's approval, then CF-10
(the reliability layer, design already written).

## 16. What CF-12 built (the improvement package, 2026-12-15)

APP_VERSION `0.13.0-cf12`. Migration `0014_cf12.sql`. Four parts,
all in this same Worker (no new project):

### Two-pool minutes (owner's final model)

The single 300-minute pool is gone. Per ACTIVE CORE agent
(99 PLN gross/month, unchanged): **60 landline + 60 mobile
minutes** in two separate pools (`core_agents.landline_minutes`,
`mobile_minutes`; migration 0014 rebases the never-deployed 300
rows to 60+60 — only local/test data ever existed). Every session
carries a `call_type` (`core_sessions.call_type`): declared by
the caller at session start (e.g. the telephony bridge's number
type); when undeclared it defaults from the channel — voice →
mobile, text → landline. Balance and the hard 402 are PER POOL:
an exhausted landline pool never blocks mobile sessions.
Charging is unchanged in shape (real elapsed time, rounded up,
exactly once at session end, idempotent) but the ledger
(`core_minutes_ledger.pool` + `call_type`, unique per
(session, pool)) records which pool paid.

**Add-on pack** (`core_minute_packs`, `POST /v1/core/minute-packs`):
49 PLN gross buys **at most 300 minutes = 200 mobile + 100
landline**, two sub-pools with their own limits, consumed only
AFTER the agent pools (allocation order at charge time:
agent → pack → recorded overage, never dropped). There is no
750-minute pack and no percentage cap — the owner's final
correction governs. Purchase is `payment_unconfigured` with
manual activation, exactly like agents; no payment is pretended.
The PWA counter shows both pool bars (agent + pack split), the
agent list (60+60 per agent) and the pack offer/list.

### Model-driven function calling

A chat turn now offers the model the organization's tools:
active integrations visible to the session's application plus
read-only internal tools (`core_account_status`). Providers with
OpenAI-compatible tools (Groq/Mistral, Gemini via its
functionDeclarations mapping) receive native tool definitions;
Workers AI reports the named degradation `tools_unsupported` and
the turn continues text-only (the explicit `tool_call` escape
hatch of CF-11 still works everywhere). The loop is bounded
(`MAX_TOOL_ITERATIONS = 3`, same provider continues, fresh policy
decision per continuation): model tool_call → JSON Schema
validation BEFORE any wire call (invalid parameters execute
nothing and are reported back to the model) → approval gate
(`requires_approval` parks the call in the CF-9
`pending_approvals` queue, kind `integration_call`, unexecuted) →
execution through the egress `callIntegration` only → the result
returns to the model as the turn's continuation. Turn responses
report `tools_used` and `function_calling`
(`native`/`tools_unsupported`/`not_offered`); every execution is
a `core_tool_calls` row and audited. Tests run end-to-end against
the HTTP fixture (real Groq-shaped tool_calls) and the fake
adapter.

### D1 write governor + retention

`src/governor.ts` wraps the D1 binding at every entry point
(fetch/queue/scheduled and the CoreBrainDO): every write statement
through application code is counted (batched into
`d1_write_budget_days` at most once per 10 writes per isolate —
an ESTIMATE with a named error bound, not a billing meter; the
governor's own bookkeeping bypasses the counter). Limit:
`D1_WRITES_DAILY_LIMIT`, default 90 000 (the Free plan's
100 000 rows/day minus 10%). At 70%/90% the governor writes one
`governor.write_threshold` audit entry per threshold per day;
Mission Control and `GET /v1/core/status` show the level. At
100% ONLY deferrable writes are refused (`GovernorDeferredError`,
code `d1_write_budget_exhausted`): today that is watch snapshots —
the watch cycle settles `skipped` with an audit entry and retries
next cycle. The minutes ledger and the audit chain are NEVER
refused; nothing financial is silently dropped.

Retention is the ninth DREAMS section (`src/retention.ts`,
window `RETENTION_DAYS`, default 90): watch snapshots older than
the window are deleted except the newest per target; `core_turns`
of ended sessions past the window are deleted; the audit chain is
pruned ONLY as a verified prefix — entries are checked link by
link from genesis (or the previous segment head), an
`audit_archive_segments` row (range, count, head hash, retention
run id) is stored BEFORE the delete, a summary audit entry is
appended after, and `verifyAuditChain` understands segments (it
starts from the newest segment head). An unverifiable or
legacy-only prefix is left untouched and reported. The section
reports all counts into the dream item; retention is global to
the database, so the first chunk of a night does the work.

### Integration presets

`core_presets` (seeded by migration 0014 — templates are DATA,
not special code): `calendar_ics` (read-only ICS/CalDAV pull,
GET, no secret; fetched feeds are parsed into structured events
by `parseIcsEvents` — RRULEs are flagged, not expanded: a named
limit), `crm_generic` (REST contact upsert; field mapping lives
in the integration's `config.mapping` and renames parameter keys
on the wire), `telephony_status` (call-status reads; requires
the owner's endpoint + `HALONET_API_TOKEN` secret NAME — without
a registered bridge it shows nothing and fakes nothing).
`GET /v1/core/presets`, `POST /v1/core/presets/:key/activate`
(owner supplies endpoint/secret name), `POST
/v1/core/integrations/:id/configure` completes configuration.
Activation with missing requirements creates the integration in
the named status `unconfigured` — visible in the PWA, listed in
the registry, and NOT callable (invocations answer 409) until the
requirements are met.

### Honest statuses after CF-12

Payments `payment_unconfigured` (agents AND packs); telephony
`telephony_unconfigured` without the owner's bridge; server TTS
`unconfigured`; Workers AI chat `unverified_live` and now also
`tools_unsupported` for function calling (named, not silent);
the D1 governor is an application-level estimate, and the
platform question from the CF audit (real D1 queries-per-
invocation limit) still awaits the owner's test deploy. Next:
the CORE UI LUMEN increment (owner-ordered, right after CF-12),
then CF-10 (reliability layer, design written; its migrations
renumber from 0015).

### CF-13 — LUMEN visual identity (built)

A UI/UX-only increment over the CF-9 PWA in `public/` (version
`0.14.0-cf13-lumen`; no endpoints, logic or migrations changed).
LUMEN is the owner's authored style from SALDO — light passing
through a ledger — with a CORE-specific signature: a **living
brain-signal line** (canvas in the Command Centre header and in
Mission Control) whose shape is a pure, deterministic function
of the Mission Control aggregate (`buildSignalShape` in
`public/app.js`, delimited by `LUMEN-SIGNAL` markers and unit
tested by evaluating the shipped source on seeded and empty
aggregates). Amplitude and baseline derive from pyramid activity
(missions in progress, findings open, steps waiting approval,
sessions 24 h) and measured FORECAST quality (1 − mean Brier
over settled forecasts; no settled sample → no quality term —
the line never pretends to a quality it has not measured). No
data in any section → a flat, dim line plus a named empty state.
The pulse animates only while activity > 0, the tab is visible
and reduced motion is off; refresh rides the app's existing
refresh points (boot, post-turn, Mission Control refresh,
visibility return).

The rest of the layer: light instead of colour on the graphite
base (alerts flash warm — pool ≤ 15%, header minutes ≤ 10%,
pending approvals, budgets card at governor `alert_90` /
`exhausted`; provider status as a point of light, warm on
failover per the router attempts list); counters set as large,
light, tabular figures; glass cards with a lit top edge; a
**light seal** shown when the owner decides an approval or a
DREAMS proposal (the decision itself remains the audit record —
the seal only makes it visible); beam-like view transitions.
Accessibility is specified, not decorative:
`prefers-reduced-motion` kills transitions and the pulse and
makes message scrolling instant; a Settings high-contrast
toggle (`body.hc`, persisted in `localStorage` as `core_hc`)
and the `prefers-contrast: more` media query replace glow with
thicker strokes and outlines (the canvas line included); text
contrast stays ≥ 4.5:1. The service worker cache bumped to
`core-shell-v3-lumen`; the icon redrawn as the signal motif.
Proof: 144/144 Miniflare tests (142 regression + 2 CF-13: shell
content assertions and the `buildSignalShape` unit test),
typecheck and `wrangler deploy --dry-run` green. Next in the
owner's queue: CF-10 (reliability layer; migrations renumber
from 0015).

### CF-15 — NUMBERS: automated number provisioning (built)

Owner directive 2026-12-15 ("Napisz automatyzacje wykupywania
numerow, podkrec aplikacje"): CORE now buys and renews its phone
numbers itself. Provider of record is **Zadarma** — chosen over
HaloNet/ACTIO/Twilio/Telnyx on the verified 2026-12-15 comparison
(docs/CF14_TELEPHONY_HALONET_DESIGN.md): it is the only candidate
with a real, free, documented order API
(`/v1/direct_numbers/country|available|order|prolong|set_sip_id`)
AND free on-net calls; HaloNet has no public API at all, Twilio
sells no Polish geographic numbers and bills every leg. Version
`0.15.0-cf15-numbers`, migration `0015_numbers.sql`.

- **Signed egress, fifth class.** `callZadarmaApi` in
  `src/egress.ts` (class `provider_api`; the egress_events CHECK
  was rebuilt accordingly): fixed destination `zadarma` (host from
  `ZADARMA_BASE_URL`, default api.zadarma.com), paths confined to
  the documented `/v1/` set, audit-before-connect. The Zadarma
  signature — base64 of the hex HMAC-SHA1 of
  `path + query + md5(query)`, params sorted, PHP RFC1738
  encoding — is computed inside the gateway; the secret
  (`ZADARMA_API_KEY`/`ZADARMA_API_SECRET` Worker secrets) exists
  nowhere else. MD5 is implemented in pure TypeScript
  (`src/zadarma.ts`) because WebCrypto has none, and is
  cross-checked against node:crypto in tests. Absent secrets =
  blocked `unconfigured` before any connection.
- **Orders are financial actions.** `src/numbers.ts`:
  `number_orders` (order/prolong) settle exactly like tool calls —
  created by `requestNumberOrder` under three rules: (1) approval
  first by default (`telephony_settings.require_approval`, default
  on) — the order parks as a `pending_approvals` row of the new
  kind `number_order` (table rebuilt in 0015) and the approvals
  resolver executes it exactly once; rejection closes it with no
  provider call; (2) an optional monthly budget cap re-imposes
  approval whenever an order's cost is unknown or would cross the
  cap; (3) no double buys — dedupe on assigned numbers and open
  orders, execution claims the row with a conditional UPDATE, and
  number choice skips numbers the organization already holds.
  With the gate relaxed, orders run through the core-events queue
  (`number_order` message kind). Provider refusals settle the
  order `failed` with the provider's own message.
- **Automation.** `ensureCoreMainNumber` (the one CORE number),
  `provisionNumberForPerson` (one `user_did` per person when
  `auto_provision_users` is on), `scanNumberRenewals` (numbers
  expiring within 7 days: a prolong order when `auto_renew` is on
  — still through the same gates — or a named needs-attention list
  when off), wired as the tenth DREAMS section `numbers`, plus
  `syncNumbersFromProvider` reconciling the registry with the
  provider account (adds/refreshes only, never deletes).
  Bought numbers route to the organization's `sip_id` when set
  (routing failure is a warning on the order, not a failed
  purchase — the number exists). Registry: `phone_numbers` with
  roles `core_main`/`user_did`/`unassigned`, provider payload kept
  raw in `provider_json`.
- **Surface.** Routes `GET /v1/core/numbers`, `PUT
  /v1/core/numbers/settings`, `GET /v1/core/numbers/catalog`
  (live destinations/available), `POST /v1/core/numbers/orders`,
  `.../provision-person`, `.../sync`, `.../renew`. The PWA gained
  a numbers panel next to telephony: provider status, registry,
  orders, monthly known spend, expiring count, and the three
  automation switches + budget + SIP target. The CF-12
  `telephony_status` preset seed was corrected (it named a
  nonexistent `HALONET_API_TOKEN`; now `ZADARMA_API_KEY`).
- **Honest limits.** Live status `unverified_live`: no Zadarma
  account/keys exist yet, so nothing has bought a real number;
  tests run against a local fixture that VERIFIES the documented
  signature with node:crypto (a wrong signer gets 401). Polish
  numbers may require document verification at the provider — an
  order can therefore land as connected-but-pending-verification
  provider-side; the registry stores the provider payload raw
  rather than paraphrasing it. The voice bridge itself (SIP/RTP)
  remains CF-14 scope — CF-15 provisions numbers and routing, it
  does not carry calls.
Proof: 152/152 Miniflare tests (144 regression + 8 CF-15:
signature vectors, unconfigured block, approval execute-once +
dedupe, rejection, queue purchase + catalog, budget gate,
renewal scan + prolong, sync + egress trail), typecheck green.
Queue note: CF-10's migrations renumber from 0016 (0015 is taken
by CF-15).

### CF-16 — ADMIN: the owner's console (prompts + credential vault) (built)

Owner directive 2026-12-15: expand the admin panel — improve the
application by prompt from inside the panel, and a window to
paste the Zadarma API keys. Version `0.16.0-cf16-admin`,
migration `0016_admin.sql`. A new PWA view "Panel admina" carries
both capabilities.

- **Improvement prompts (src/admin.ts).** POST /v1/admin/prompts
  records the owner's directive in `admin_prompts`; when a chat
  model is configured, the existing router drafts an
  implementation plan in Polish (status 'planned', provider and
  model named on the row; no model → stays 'recorded' with an
  honest note, the directive is never lost). The owner approves or
  rejects in the panel. Approval executes NOTHING — the decide
  response carries `executed: false` — it queues the directive
  for the gated build pipeline (PROPOSE → REVIEW → TEST →
  APPROVE → DEPLOY) that every CORE change goes through. A Worker
  cannot rewrite or redeploy itself, and the panel says so in
  plain Polish instead of pretending to self-modify.
- **Credential vault (src/vault.ts).** PUT
  /v1/admin/credentials/zadarma stores the pasted key pair in
  `provider_credentials` encrypted with AES-GCM; the key is
  derived per (organization, provider) by HKDF-SHA-256 from the
  PEOPLE_HMAC_KEY Worker secret (domain salt 'core-vault-v1').
  No PEOPLE_HMAC_KEY → the vault refuses (`vault_unconfigured`);
  there is deliberately no fallback key for stored credentials.
  Plaintext is never stored, logged, audited or returned — status
  (GET) exposes only `configured`, the source and the key's last
  4 characters; audits record the set/clear events with the key
  tail only. DELETE removes the panel copy.
- **One resolution order everywhere.** `resolveZadarmaCredentials`
  (env secrets → vault → null) is now the single source the
  egress gateway signs with; `zadarmaConfigured` became async and
  organization-aware, and `numbersStatus` reports
  `credential_source` ('env' | 'panel' | null). A wrong master
  key or another organization's row resolves to unconfigured,
  never to an error carrying material. Tests prove panel-stored
  credentials drive a full fixture number purchase end-to-end,
  with the fixture verifying the Zadarma signature of the
  decrypted secret.
Proof: 158/158 Miniflare tests (152 regression + 6 CF-16: vault
roundtrip/refusals/precedence, panel-creds purchase, credentials
API hygiene incl. audit metadata, prompts lifecycle with
executed:false, scope gates, served admin shell), typecheck and
wrangler dry-run green; SW shell cache bumped to
`core-shell-v4-admin`. Queue note: CF-10's migrations renumber
from 0017 (0015 = CF-15, 0016 = CF-16).

### Correction (2026-12-15): Gemini removed from the chat plane

Owner decision: configure every integration at deploy **except
Gemini** — the free Gemini API tier may not serve users in the EEA
and uses submitted content to improve Google products, which also
conflicts with CORE's no-exfiltration rule. Gemini is therefore
removed entirely, not merely left unconfigured: it is absent from
`CHAT_CHAIN` (now Groq → Mistral → Workers AI → OpenRouter free
Muse Ember last), from the chat adapters and policy seeds, and
from the egress chat registry (`resolveChatDestination` returns
null for it, so no key or config can reach it). There is no
`GEMINI_API_KEY` secret to set at deploy. Earlier sections above
describe the CF-11 state as built and are superseded by this note
where they name Gemini in the chain.

## 17. CF-15 → CF-18 (numbers, admin, llmOptimizer, LEARN+CONTEXT, 2026-12-15)

- **CF-15 NUMBERS** (migration 0015): Zadarma number registry,
  approval-gated automatic purchase, budget gate, renewals as the
  10th DREAMS section, numbers panel in the PWA. Live status
  `unverified_live` (no owner Zadarma account yet); the SIP/RTP
  voice bridge remains CF-14 scope.
- **CF-16 ADMIN** (migration 0016): owner improvement prompts
  (recorded/planned, approval executes nothing — it queues the
  directive for the gated build pipeline) and the Zadarma
  credential vault (AES-GCM in D1, HKDF from `PEOPLE_HMAC_KEY`;
  env secrets win over the vault; values never returned).
- **Google re-admitted** (owner decision, reversing the morning
  exclusion; free-tier EEA/training caveats recorded in code):
  Gemini is back in the chat chain (Groq → Mistral ×2 → Gemini →
  Workers AI → NVIDIA → OpenRouter, `gemini-3.8-flash`), Google
  Cloud Speech is the second STT adapter and Cloud TTS the
  primary server voice (native Polish). OpenRouter is free-only
  Muse Ember as the last resort; NVIDIA NIM chat + speech ride
  the trial terms (testing/evaluation only).
- **CF-17 llmOptimizer** (migration 0020, `src/llm-optimizer.ts`):
  the single owner of pool config (free/paid entries, list
  prices, daily caps), usage telemetry (`llm_usage_events` +
  `llm_usage_daily` aggregates — period-keyed, so daily/monthly
  reset is structural), the agent run guard (`llm_runs`:
  max steps/cost per runId, stops persisted as `stopped_limit`),
  routing advice for the chat router (skip a free pool at ≥90%
  of its cap; cooldown is a circuit breaker opened only by a
  streak of ≥2 infrastructure errors — a lone 429 is weather,
  handled by in-turn failover), and the paid fallback (Gemini
  Flash-Lite, only behind `LLM_PAID_FALLBACK_ENABLED=1` and the
  $1/day + $10/month default budgets). Errors are sanitized
  before they are stored. Admin surface:
  `GET /v1/admin/llm-optimizer` + a card in the PWA admin view.
  Recording happens at the existing per-attempt ledgers of the
  chat router, the mission model plane and the voice provider —
  one point per plane, no duplicated logic.
- **CF-18 LEARN + CONTEXT** (migration 0021, `src/learn.ts`,
  `src/context.ts`; design: `docs/CF18_LEARN_CONTEXT_DESIGN.md`):
  CORE learns continuously. An hourly cycle (watermarked per
  organization in `learn_cycles`, driven from the existing
  15-minute cron) runs the due WATCH review, turns structured
  `person_fact` evidence in new findings into people facts
  through the existing people gate (sensitive or low-confidence
  candidates become owner proposals, never silent writes), and
  stores the hour's delta. Before every chat turn, both turn
  paths assemble one context pack — morning brief → 24 h of
  learn deltas → per-question retrieval (people, findings,
  memories, open missions) → live counters — under a ~1600-token
  budget, every item source-tagged, sensitive facts excluded,
  findings deduplicated across sections. Mission Control shows
  the latest cycle.

## 18. What CF-19 and the CF-10 wiring built (2026-12-15)

CF-19 (LUMEN ULTIMATE + Voice Presence): the PWA's own named
style and a persistent voice dock on every view — conversation
never covers the application. Deterministic Polish voice commands
(wake word, call intent, view switching, live balance/approvals/
learning answers) precede a normal chat turn. The owner voice
profile recognizes by idiolect from STT transcripts (migration
0022; transcripts only, never audio); voice biometrics are
`unconfigured` — no connected free provider has a speaker-
embedding model, and the API states this in `biometric_status`.

CF-10 wiring (on top of the pushed 0017–0019 foundation):
`src/incidents.ts` — regression cases from resolved failures,
the regression set + proposal approval gate, incidents with a
hard close rule, shadow→canary rollouts with automatic rollback
and human-only promotion, and the quality exceptions report.
Seams: kill switch + autonomy ladder gate every mission model
step; Brain failure feedback opens incidents and burns error
budget; DREAMS gains the `quality` section; `/v1/reliability/*`
API + the admin reliability card. Suite: 192/192.

## 19. What CF-21 built (DZIEŃ DOBRY: ecosystem registration + welcome tutorial, 2026-12-15)

The ecosystem onboarding standard (contract:
`docs/ECOSYSTEM_IDENTITY.md` §3a), built in CORE as the identity
home and meant to be adopted identically by SALDO and HALO:
registration first, then the tutorial, then the app.

- **Accounts (migration 0024, `src/accounts.ts`):**
  `ecosystem_accounts` (contract fields, subject type
  osoba_prywatna/jdg/spolka/fundacja, PBKDF2-SHA256 password
  hash, per-account organization + personal API key),
  `app_links` (core/saldo/halo, active), `ecosystem_sessions`
  (token hashes only, 30 days), `ecosystem_consents` (consent
  key + legal-package document version + timestamp — the
  evidence), `registry_lookups` (lookup evidence + the hourly
  per-IP rate-limit counter). Session tokens (`eco_…`) resolve
  inside `requireApiKey` to the account's personal key context,
  so the whole PWA surface works for account holders; the owner
  key and the admin gate are untouched (an account session has
  no `admin` scope).
- **Two registration modes:** entity mode auto-fills from GUS
  BIR after the NIP (below) and collects a representative;
  private-person mode is fully manual (a consumer is in no
  registry) with an optional, explained PESEL and the consumer
  withdrawal-instruction consent. Google/Apple sign-up is
  designed but `unconfigured` (no OAuth wiring; the API reports
  the status and the form says so).
- **GUS BIR + VAT white list (`src/gus.ts`):** the SALDO pattern
  ported, not reinvented — SOAP 1.2 session (login → sid cached
  55 min → search → full report BIR11OsPrawna/BIR11OsFizyczna…),
  the live-verified field parsers, NIP checksum, postal-code
  normalisation, and the MF white-list status mapping. All calls
  leave through the egress gateway (`callGusBirApi` for the SOAP
  service, a fixed-host `vat-whitelist` read destination for the
  white list). No `GUS_BIR_KEY` → `gus_unconfigured` with the
  free-key instruction; the public GUS test environment is
  reachable only with `GUS_BIR_ENV=test` and its data is labelled
  a 2014 snapshot. PKD codes are intentionally not ported
  (registration does not need them).
- **Tutorial:** seven plain-language steps in the PWA with the
  ecosystem message; progress (`tutorial_step/done/skipped`) is
  stored on the account, skippable, resumable from "Więcej".
  HALO's Zadarma number gate comes after this tutorial and is
  HALO's own step (contract §3a), not part of CF-21.
- **CF-22 hook:** the PWA flow carries a dedicated `greeting`
  state between registration success and the tutorial
  (`#greetingMoment` in `view-greeting`) — static in CF-21; the
  WOW welcome animation (UI_SYSTEM.md §11) mounts there in
  CF-22 without touching the registration or tutorial logic.

## 20. What CF-23 built (test plan, number top-up, monthly minute renewal, WOW number, 2026-12-15)

- **Economics first:** `core-media/CF23_ANALIZA.md` — the 15 PLN
  test verified against Zadarma's official price list (geographic
  number $4/mo monthly vs $2/mo annual billing; incoming calls
  free; outgoing PL 0,05–0,088 PLN/min) and Stripe PL's official
  fee (1,5% + 1 PLN). Verdict: viable only with annual-billed
  numbers in a shared pool, a 30-day term and the 30-queries/day
  fuse; the 5 PLN top-up honestly buys +7 days, never a month.
- **Test plan (migration 0025, `src/testplan.ts`):**
  `core_test_plans` (window, learning-consent flag, provenance),
  `core_test_topups`, `core_query_usage` (per Warsaw day).
  Activation files the number through CF-15 `requestNumberOrder`;
  `requireMinutes` admits an active test; `assertTestQueryBudget`
  runs before every turn in `CoreBrainDO.handleTurn` and
  `runCoreTurnD1`; `learningAllowed` gates `runLearnCycle`.
- **Stripe:** `StripePurchaseKind` gains `test` / `test_topup`
  (one-time Checkout, consent in metadata, webhook-only
  activation, per-kind price configuration). Live catalog: Agent
  description gained the monthly-renewal sentence; "CORE — Test"
  (15 PLN) and "CORE — Doładowanie numeru (test)" (5 PLN)
  products/prices created.
- **Monthly renewal:** `getCoreBalance` windows AGENT-pool
  charges to the current Warsaw month (`minutes_period_start` in
  the DTO); pack charges remain all-time.
- **PWA:** Licznik gains the test card (offer, consent checkbox,
  status, top-up) and the renewal copy; Pomoc gains the 3-step
  number mini guide (also a strip in Potwierdzenia); the WOW
  number materialization (`#wowNumber`) fires once per real
  assignment from `refreshNumbers`/`refreshTest`.
