# RADAR — Cloudflare-only architecture (plan change, 2026-12-14)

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
