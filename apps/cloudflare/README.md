# CORE — Cloudflare edition (apps/cloudflare; slices CF-1..CF-8 + CF-11 CORE)

The monitoring heart and the mission engine of CORE (built under the former name RADAR) as a single
Cloudflare Worker + D1:

- **Cron Trigger** (`*/15 * * * *`) runs due WATCH checks: fetch →
  SHA-256 → snapshot → diff → deduplicated alert — the Stage 5 rules,
  ported from `apps/worker/src/watch.ts`.
- **HTTP API** (Stage 8 API keys, `rdr_…`, SHA-256 hash + prefix only):
  `GET /healthz`, `GET /readyz`, `GET /v1/sources`,
  `POST /v1/sources/:id/verify`, watch CRUD (`/v1/watch…`),
  `GET /v1/alerts`, `GET /v1/audit/verify` (hash chain, same
  canonicalization as migration 0010 / `@radar/domain`).
- **Providers** (Workers fetch): RSS, web-fetch (URL-rule SSRF guard —
  Workers has no DNS API; the difference vs the Node guard is named in
  `src/providers.ts`), KRS, ELI, BZP, plus CF-1 whole-network adapters:
  GDELT, NBP, Hacker News, plus CF-4 adapters below. Registry-only
  verified integrations are seeded by `migrations/0002_integrations.sql`.
- **Missions (CF-2)**: `workflow_templates` seeded as data
  (`company-research`, `market-scan` — verbatim from the monolith),
  a D1 mission/step state machine (`queued/running/waiting_approval/
  blocked/done/failed/dead`) checkpointed after every step attempt,
  driven by a **real Workflow** (`MissionWorkflow`, one instance per
  mission; approvals park in `waitForEvent` and resume via
  `sendEvent`). `POST /v1/missions` (required `Idempotency-Key`,
  Stage 8 per-key namespace), `GET /v1/missions[/:id]`,
  `POST /v1/missions/:id/approve|reject`, `GET /v1/usage/steps`.
  External/draft steps execute only after a recorded approval and
  still send nothing (`drafted: true, sent: false`).
- **Step budget**: the Free plan's 3,000 Workflow steps/day are
  reserved before a mission starts and accounted in D1
  (`step_budget_days`); exhaustion is an honest
  `429 step_budget_exhausted`, never a silent platform failure.
- **Rate limiting (CF-2)**: a SQLite-backed Durable Object per API
  key (`RateLimiter`) — atomic fixed-window counter, 429 with
  `Retry-After`. The CF-1 per-isolate counter remains only as a
  named fallback when the binding is absent.
- **Web Push (CF-3)**: the full protocol implemented from scratch on
  WebCrypto in `src/push.ts` — VAPID JWTs (ES256, RFC 8292) and
  `aes128gcm` payload encryption (RFC 8291 + RFC 8188), because the
  Node `web-push` library does not run on Workers. Subscriptions
  belong to the API key's organization (`GET /v1/push/config`,
  `POST|GET /v1/push/subscriptions`, `DELETE
  /v1/push/subscriptions/:id`, `POST /v1/push/unsubscribe`; scopes
  `push:read`/`push:write`). Notifications fire claim-then-send for
  new WATCH alerts, terminal missions and parked approval steps —
  the Stage 7 payload policy (generic text + event type only) and
  the `push_unconfigured` behaviour without VAPID keys are at parity
  with the monolith.
- **Push fan-out (CF-6)**: deliveries go through Cloudflare Queues
  (`src/pushqueue.ts`, migration 0007). An event still claims its
  one-shot marker first; the producer then writes one
  `push_deliveries` row per subscription, reserves the day's queue
  operation budget in D1 (`queue_budget_days` — one delivered
  message = write + read + delete = 3 ops; enforced default limit
  **9,000 ops/day**, a 10% margin under the Free plan's 10,000, for
  redeliveries and other account queue traffic;
  `PUSH_QUEUE_OPS_DAILY_LIMIT` overrides) and enqueues one message
  per delivery carrying only `{ delivery_id, subscription_id,
  type }`. The same Worker's `queue()` consumer sends with the CF-3
  protocol and settles each row (`sent` / `gone` on 404+410 /
  `failed` → `dead` after 3 attempts, audited); the consumer is
  sized conservatively in `wrangler.toml` (batch 10, concurrency 5)
  and names a dead-letter queue for unhandled consumer crashes only.
  Budget exhaustion settles the event's rows as `budget_skipped`,
  counts them on the event (`push_deliveries_skipped`) and audits
  the skip — never a silent loss, never a fake delivery.
  `GET /v1/push/config` reports `fanout_mode` (`queue` |
  `sync_fallback`) and the day's `queue_budget`;
  `GET /v1/push/deliveries` (scope `push:read`, own org, limit/offset)
  shows the fan-out state. Without the queue binding the CF-3
  synchronous sender (cap 40/event) is the fallback and names itself
  `sync_fallback` in the config response and audit; production
  always binds the queue. **Retention caveat**: Queues keep a
  message at most 24 h on Free — a delivery still queued after that
  is dropped by the platform and its row stays `queued`/`failed`
  (visible, never delivered); a push-service outage longer than
  24 h loses that window's deliveries.
- **Watch adapters (CF-4)**: Sejm proceedings/votings, dane.gov.pl and
  GitHub promoted from registry-only to real watch types (target
  grammar below), on the same snapshot/diff/alert/dedupe path and
  push events as every other watch. GitHub sits behind a **hard
  hourly budget guard** in D1 (`provider_budget_hours`, migration
  0005): the exact request count of a check is reserved atomically
  before anything is spent upstream; exhaustion skips the check
  (`status: 'skipped'`, manual check answers 429 with `retry_at`,
  next run moves to the window reset) and writes a
  `watch.check_skipped` audit entry — never a silent success.
- **Watch adapters (CF-5)**: Wikidata, Wikipedia and EUR-Lex promoted
  from registry-only (grammar below), same snapshot/diff/alert/dedupe
  path and push events. EUR-Lex is the guarded exception: the source
  is seeded **`unstable`** and the adapter runs only user-supplied
  SPARQL SELECT templates — the direct CELEX mode was rejected on
  live evidence (details below the grammar table).

## Watch target grammar (CF-4 types)

| type | `target_ref` | requests/check | content |
|---|---|---|---|
| `sejm` | `"10"` (term) or `"10/71"` (term/proceeding) | 2 | term: votings index (last 25 sitting days) + latest proceeding title/dates/agenda text; proceeding: agenda + every voting with yes/no/abstain counts |
| `dane-gov-pl` | `"dataset:313"` (bare `"313"` normalized) or a search query | 1 | dataset: structured fields (title/modified/resource_modified/resources/formats — volatile download counters excluded); query: top 25 by `-modified`, `<mark>` highlights stripped |
| `github` | `"owner/repo"` or `"owner/repo#releases\|#commits\|#issues\|#repo"` (a pasted repo URL is normalized) | 3, or 1 with a feed suffix | releases (tag/date), commits (sha7/date/first message line — author e-mail never stored), open issues (PRs filtered out), or repo metadata |

Targets are validated and normalized at creation (400 `invalid_target`
on malformed input); GitHub watches additionally require
`schedule_minutes >= 15`.

## Watch target grammar (CF-5 types)

| type | `target_ref` | requests/check | content |
|---|---|---|---|
| `wikidata` | `"Q270"` or `"Q270#P31,P625"` (property filter) | 1 | labels PL/EN, descriptions PL/EN, sitelink count, and per-property canonical mainsnak values (one top-level `claim_P…` field per property, so a structured diff names the changed property; statement ids/references/rank churn are excluded, a non-`normal` rank is kept as signal) |
| `wikipedia` | `"Warszawa"` (= `pl:`), `"en:Warsaw"`, optional `#content` suffix | 1 | revisions mode: latest revision id/parent/timestamp/editor/comment, size, categories (hidden excluded) — the extract is deliberately NOT included, so text churn alone does not alert; content mode adds the lead extract's SHA-256 + length |
| `eur-lex` | a SPARQL SELECT query (PREFIX/BASE allowed) | 1 | canonical result rows (`var=value` lines, sorted); the query must contain `LIMIT n` with 1 ≤ n ≤ 1000, SPARQL Update keywords and `SERVICE` federation are rejected at creation |

Examples:

```json
{ "type": "wikidata", "target_ref": "Q270#P31,P625" }
{ "type": "wikipedia", "target_ref": "pl:Warszawa#content" }
{ "type": "eur-lex", "target_ref": "PREFIX cdm: <http://publications.europa.eu/ontology/cdm#>\nSELECT ?dateDoc ?inForce WHERE { <http://publications.europa.eu/resource/cellar/3e485e15-11bd-11e6-ba9a-01aa75ed71a1> cdm:work_date_document ?dateDoc ; cdm:resource_legal_in-force ?inForce } LIMIT 10" }
```

**Wikimedia fair use** (Wikidata + Wikipedia): one request per
check, and the adapters send a descriptive User-Agent —
`CORE-CF/0.11 (+https://github.com/axelgadomski420/RADAR; contact:
not-configured)`. The contact is a **placeholder**: Wikimedia's
User-Agent policy asks for a reachable operator contact, so put a
real one in `WIKIMEDIA_USER_AGENT` (`src/providers.ts`) before any
production deployment; no production contact is invented here.

**EUR-Lex honesty box.** Live verification on 2026-12-14 (full table
in `docs/CORE_AUTONOMY_AUDIT.md` §11) showed: subject-bound SPARQL
queries answer in ~0.55–0.8 s, but a literal pattern match on
`cdm:work_id_document` returns **0 rows for an existing CELEX**
(false negative), `STR()`/`CONTAINS()` filter scans take
**52.6 s / 57.1 s**, and CELLAR REST content negotiation on
`/resource/celex/{celex}` redirects to a **62,364,518-byte**
full-object RDF (26.3 s) — over the 2 MB response cap. A direct
"watch this CELEX document" mode is therefore **not implemented**;
watch a known CELLAR work URI with a subject-bound SPARQL template
instead (as in the example). The adapter enforces a hard timeout
(`EURLEX_TIMEOUT_MS`, default 20,000 ms, clamped 1,000–30,000): a
slow query class fails the check as an honest `timeout` error with
health evidence, never hangs the cron, and never produces a false
alert. The registry status stays `unstable` for exactly these
reasons.

### GitHub budget and token

Unauthenticated GitHub allows **60 core requests/hour per egress
IP** — and Workers egress IPs are shared with other tenants, so that
bucket is never exclusively RADAR's (live-verified 2026-12-14:
`remaining` moved between calls without our spending). The local
guard therefore defaults to **50/hour** for the whole edition
(account-global, not per organization — the limit it protects is
global too). One composite GitHub watch every 15 minutes spends
12/hour; four such watches nearly exhaust the unauthenticated
budget, which is exactly what the guard then enforces honestly.
Setting the `GITHUB_TOKEN` secret (`wrangler secret put
GITHUB_TOKEN`) raises the upstream limit to 5,000/hour per token and
the guard default to 4,500/hour; `GITHUB_HOURLY_BUDGET` (plain var)
overrides the guard either way. Upstream `x-ratelimit-remaining` is
recorded in every GitHub snapshot summary as evidence, and an
upstream 403/429 rate-limit answer surfaces as `rate_limited` with
`retry_at`, distinct from a local budget skip.

There are **no user sessions in this slice** — API keys are created out
of band (e.g. `wrangler d1 execute`) or by the main stack's integration
admin. See `docs/CLOUDFLARE_ARCHITECTURE.md` for the full mapping, the
free-plan ceilings and every named degradation.

## Local development

```bash
pnpm install
pnpm --filter @radar/cloudflare test        # Miniflare v5 + local fixtures
pnpm --filter @radar/cloudflare typecheck
pnpm --filter @radar/cloudflare dev         # wrangler dev (needs a local D1)
```

The test suite (`test/worker.test.ts`, 60 tests: 15 CF-1 + 12 CF-2 +
8 CF-3 + 10 CF-4 + 8 CF-5 + 7 CF-6) runs on the Miniflare v5 API: the Worker is constructed with
the config-based `workers[].config` options (typed `env` binding
objects — D1, plus the CF-2 `durable-object` and `workflow` bindings
pointing at the Worker's own `config.exports` — and an inline module
manifest built by esbuild into `.test-dist`, with
`cloudflare:workers` kept external), D1 is reached through
`mf.getD1Database('DB')` with migrations 0001–0007 applied
statement-by-statement (D1's `exec()` is
line-based), persistence is isolated in a fresh temp directory per
run, and the cron handler is exercised both directly (`runDueChecks`)
and through a real scheduled-event dispatch
(`mf.getWorker().scheduled(...)` — v5 has no `dispatchScheduled`).
CF-2 scenarios run missions on the **real Workflow engine** in
Miniflare (creation reports `executor: 'workflow'`; tests poll the
API until terminal states), drive the rate-limit DO both through
parallel HTTP requests and directly over RPC with injected time, and
cover the in-process executor fallback by importing the engine with a
binding-less env. The suite's daily step budget is set to 50
(`WORKFLOW_STEPS_DAILY_LIMIT`) so accounting is exercised for real;
the exhaustion test drives the counter to the limit in D1.
CF-3 scenarios run a **second Miniflare instance** whose env carries
a throwaway VAPID pair (generated in the test file, never committed):
a local fake push service captures the raw delivery, the test
verifies the VAPID JWT with node:crypto against the `k=` public key
and **decrypts the body with an independent node:crypto
implementation of RFC 8291/8188**, comparing the recovered payload
byte-for-byte — that decryptor was also cross-validated against the
production `web-push` library's ciphertext during development, so
the Worker's WebCrypto encryption is proven against a third-party
reference, not just against itself. The main instance has no VAPID
env, which is what the `push_unconfigured` scenarios exercise.
CF-4 scenarios add fixture routes shaped like the live Sejm /
dane.gov.pl / GitHub APIs (mutated between checks): target
validation/normalization and the GitHub schedule floor, baseline →
change → alert → dedupe per adapter, structured diff for a dataset,
PR filtering and author-e-mail exclusion for GitHub, budget
exhaustion (429 `skipped`, zero upstream requests counted on the
fixture, `watch.check_skipped` audit entry, cron `skipped` count),
upstream 403 rate-limit mapping, token Authorization + raised
ceiling, atomic parallel budget reservations, verify probes, and
re-applying migration 0005 over live data to prove snapshots/alerts
survive the table rebuild (the D1 `ON DELETE CASCADE` trap — see the
migration header). CF-5 scenarios add fixture routes shaped like the
live Wikidata / Wikipedia / SPARQL APIs: grammar validation for all
three types, canonical Wikidata snapshots with structured diffs
naming the changed `claim_P…` field, dedupe on a repeated
transition, the property filter, the `missing`-marker error path
with health evidence, Wikipedia revision alerts vs extract-only
silence in revisions mode (and the opposite in `#content` mode),
EUR-Lex row-change alerts, upstream-500 and adapter-timeout errors
without false alerts, one Web Push delivery for a Wikidata alert
across replayed notification attempts (shared CF-3 claim-then-send),
registry/probe coverage, and re-applying migration 0006 over live
data. One ordering note: the CF-4 block re-applies migration 0005
as its final scenario, so the CF-5 block first re-applies 0006 to
restore the final `watch_targets` CHECK before creating watches.
CF-6 scenarios run a **third Miniflare instance** with the REAL
queue binding (producer `{ type: 'queue' }` + consumer trigger
`{ type: 'queue' }` — Miniflare v5 ships the queue service, so
messages produced inside a watch check are delivered to the real
`queue()` handler asynchronously and the tests poll D1 until the
fan-out settles) and a **fourth instance** without the binding for
the sync-fallback scenarios (the CF-3 instance is disposed by its
own block and cannot be reused). The queue instance's operation
budget is 600 ops so the scenarios do exact accounting
(180 + 180 + 165 = 525 reserved across three fan-outs): 60
subscriptions settle `sent` with one delivery decrypting exactly,
a duplicate event creates no second deliveries, a 410 subset goes
`gone` while the rest deliver, a 500 push service retries into
`dead` (attempts = 3, audit entries counted), and driving the
counter to 591/600 makes the next event `budget_skipped` with zero
queue messages and the counter set on the alert itself.

## Web Push (CF-3): generating the VAPID keys

Push is configured purely through env — there are no defaults and no
keys in the repo. The implementation reads exactly three variables:

- `VAPID_PUBLIC_KEY` — base64url uncompressed P-256 point
  (0x04 ‖ X ‖ Y, 87 chars); public, can be a plain `[vars]` entry.
  When unset it is derived from the JWK's `x`/`y`.
- `VAPID_PRIVATE_KEY_JWK` — the private key as a JWK JSON string
  (`{"kty":"EC","crv":"P-256","x":…,"y":…,"d":…}`). This is a
  **secret**: set it with `wrangler secret put
  VAPID_PRIVATE_KEY_JWK`, never commit it as a var.
- `VAPID_SUBJECT` — the JWT `sub` claim: a `mailto:` or `https:`
  contact URI (default `mailto:radar@localhost`).

Generate a pair with Node (≥ 18) — this prints both values in
exactly the formats the Worker reads:

```bash
node -e "
const { generateKeyPairSync } = require('node:crypto');
const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const jwk = privateKey.export({ format: 'jwk' });
const pub = Buffer.concat([Buffer.from([4]),
  Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]).toString('base64url');
console.log('VAPID_PUBLIC_KEY=' + pub);
console.log('VAPID_PRIVATE_KEY_JWK=' + JSON.stringify(
  { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d }));
"
```

Without a valid JWK the Worker reports `push_unconfigured` from
`GET /v1/push/config`, refuses subscriptions with 503 and skips
deliveries with an audit entry — the monolith's honest behaviour.

Deploying requires the owner's Cloudflare account and a real D1
`database_id` in `wrangler.toml` (the committed id is a placeholder).
Nothing in this package deploys itself.

## Agent pyramid (CF-7): self-learning agents, Failure Memory, gated models

Design: `docs/CF7_PYRAMID_DESIGN.md`. Migration `0008_pyramid.sql`,
modules `src/agents.ts`, `src/learning.ts`, `src/models.ts`,
`src/findings.ts`, `src/guardian.ts`.

**Pyramid.** 21 agent contracts — the union of RADAR's monolith
contracts and SALDO's brain contracts — in three tiers:
**12 workers** (SEARCH, WEB, SOCIAL, BUSINESS, MARKET, PRICE, DATA,
DOCUMENTS, VISION, DUPLICATE, WATCH, MONITOR), **6 supervisors**
(VERIFY, SOURCE, DEEP_RESEARCH, REPORT, MEMORY, LEARNING),
**3 coordinators** (ORCHESTRATOR, PLANNER, CRITIC). SECURITY is not
an agent: it is the deterministic layer-0 policy gate. Every
contract has `can_execute: false` — this edition executes nothing
externally; the validator rejects `canExecute: true`. Contracts are
code (source of truth) and register as versioned rows in
`agent_contracts`. `GET /v1/agents` lists them with tiers and
honest runtime statuses (`active` / `skeleton` / `planned`).

**Failure Memory.** Every failed step attempt and model failure is
recorded with a deterministic fingerprint (a 1:1 port of the
monolith's learning core) and deduplicated per organization. A
strategy with ≥2 failed attempts in the same error class is
**blocked** until a human posts a retry justification
(`POST /v1/failures/:id/justify`); SECURITY is exempt. The gate runs
before step-budget consumption, so a blocked attempt costs nothing.

**Models — two tracks, both honestly labelled.**

- `workers-ai`: the `AI` binding, tier-mapped to Llama 3.1 8B
  variants (worker `…-fp8-fast`, supervisor `…-fp8`, coordinator
  full). **Status: `unverified_live`.** Miniflare has no Workers
  AI, so the test suite uses a deterministic fake adapter behind
  the same interface (`CF_TEST_MODE=1`, tests only); the
  production binding code is complete, but no live call has been
  observed yet — the first one can only happen after deploy.
- `meta-muse`: `unconfigured` without the `META_MODEL_API_KEY`
  secret (owner decision: key later); Contributor models are
  blocked in code (they train on content); `META_MUSE_BUDGET_USD`
  defaults to `0`, so every paid call is `blocked_policy`.

Every call passes gates in order: configured → anti-repeat →
per-organization policy (seed: workers-ai approved for public data
only; **nothing is approved for confidential data** — that needs an
approved policy row with a DPA reference) → neuron budget → call.
**Neuron budgets**: the Free plan's 10,000 Neurons/day pool
(`WORKERS_AI_NEURONS_DAILY_LIMIT`) split worker 5,000 / supervisor
3,000 / coordinator 1,500 / reserve 500; the reserve serves only
the coordinator (verification/escalation). Reservation happens
before the call and settles with real usage; exhaustion is an
honest `blocked_budget` with no call made. The ledger
(`model_calls`, see `GET /v1/ai/usage`) stores counts and prompt
hashes only — never prompt content. **Producer != verifier**: a
model output is verified by a different model strictly above its
tier; above the coordinator the deterministic VERIFY module is the
verifier (named ceiling). Failures escalate tier by tier and land
in Failure Memory.

**Findings** are the one result semantics: provider results, step
errors, drafts, model outputs/blocks and the CEO synthesis all land
in `findings` with typed evidence and a rule dedupe key
(`GET /v1/findings`). VERIFY checks findings against step outputs;
REPORT composes reports from findings.

**GUARDIAN + execution tokens.** Approving an external draft runs
the deterministic GUARDIAN over the frozen package first — a
`block` verdict refuses the approval (409 `guardian_blocked`); the
verdict is stored on the step. An approved draft gets a one-time
execution token (TTL 5 min) bound to the frozen package's SHA-256;
only the token hash is stored, and consuming it
(`POST /v1/execution-tokens/consume`) requires presenting the exact
package. Drafts are still never sent — the token proves the
binding for a send path this edition does not have.

**needs_reconciliation.** An upstream HTTP 409 is an ambiguous
outcome: step and mission park in `needs_reconciliation` instead of
retrying. A human resolves with
`POST /v1/missions/:id/reconcile` (`requeue` | `fail`).

**Learning cycle.** Proposals (`/v1/learning/proposals`) move
proposed → reviewed → tested → approved → deployed → monitored →
rolled_back behind evidence gates: ≥3 evidence items, a shadow
backtest on the organization's decided findings, a passing
backtest to approve, and an explicit error-cost acknowledgement
when the strategy's agent has refuted critical findings. Forbidden
scopes (security, permissions, tax-rules, pricing, providers,
external-data-sharing, irreversible-finance, budgets, approvals,
model-policies) are rejected at creation with the reason stored.
Deployment creates a new active `strategy_versions` row; rollback
reactivates the previous one; strategies unused for 90 days go
`stale` in the cron sweep. Scorecards (`/v1/learning/scorecards`)
carry findings/experience rates, drift and error cost, with
`insufficient_data` below the sample floor. The ORCHESTRATOR's CEO
synthesis step deduplicates findings, flags conflicts and produces
a Top 3 + decision package (critical findings are never demoted by
experience adjustments).

## The Brain (CF-8): one egress gateway, Brain API, FORECAST, people

Design: `docs/CF8_BRAIN_DESIGN.md`. Migrations `0009_egress_apps.sql`,
`0010_brain_tasks_memory.sql`, `0011_people.sql`; modules
`src/egress.ts`, `src/brain.ts`, `src/people.ts`.

**Egress fortress.** `src/egress.ts` is the only module that calls
`fetch()` (a static test scans all sources and fails otherwise;
the Worker has zero runtime dependencies). It offers typed
operations only — `fetchSourceRead` (GET-only provider reads
against a destination registry in code; caller headers allowlisted;
the GitHub token is injected by the gateway after the exact-host
check), `callModel`/`callWorkersAiBinding` (registered provider +
exact model + a fresh CF-7 policy decision the gateway
re-validates; payloads are `ModelTaskPayload` — a closed shape with
no field for a person, profile, facts, memory or secrets, plus a
deterministic identifier scan), and `deliverWebPush` (endpoint
loaded from D1 by subscription id + organization). Every exit is
audited BEFORE connecting and settled in `egress_events` with
host/class/method/bytes only. There is no webhook, callback,
analytics or generic-HTTP destination class. All providers, model
adapters and the push sender were refactored onto the gateway.

**Brain API** (`radar-brain/1` envelope with provenance). The
organization is the data boundary; an application is an actor
inside it (key's `application_id`; pre-CF-8 keys attach to a
`legacy` application; a disabled application refuses its keys).
Scopes: `brain:tasks:read/write`, `brain:feedback:write`,
`brain:memory:read/write`, `brain:people:read/write`,
`brain:decide:write`. No webhooks — applications poll.

- `POST /v1/brain/tasks` (Idempotency-Key per key) → a pyramid
  mission; `GET /v1/brain/tasks[/:id]` → status, findings,
  verification status (never "verified" without verified findings)
  and the forecast. Foreign objects are 404.
- **FORECAST**: before execution the brain freezes a forecast —
  outcome probabilities from the organization's own settled
  history for the task type, predicted consequences, risks from
  Failure Memory. The prediction columns are trigger-frozen and
  hash-audited. Feedback settles it with a deterministic Brier
  score; below 10 settled forecasts per type the calibration
  status is `insufficient_data` and forecasts say so.
  `GET /v1/brain/forecast/accuracy` reports the track record.
- `POST /v1/brain/feedback` → real outcomes feed Failure Memory,
  experiences and scorecards; feedback alone never changes a
  strategy, policy or budget.
- `GET|POST /v1/brain/memory` → organizational memory with
  provenance; only an explicit statement activates a record,
  everything else stays a proposal.
- **People** (`/v1/brain/people...`): facts with provenance and
  per-source confidence caps (inference ≤ 0.49, always a candidate;
  corrections supersede and need the application's
  `can_assert_user_corrections` capability); sensitive categories
  only from explicit sources and hidden without
  `people_sensitive_access`; export counted, never stored; hard
  delete + HMAC tombstones block silent re-import (set the
  `PEOPLE_HMAC_KEY` secret in production — without it a documented
  development fallback keys the tombstones).
- `POST /v1/brain/decide` → registered decision types only
  (`task_route`, `fact_precedence`, `memory_retrieval`,
  `notification_priority`), deterministic rules with rationale
  codes and abstention. A decision executes nothing.

**Honest statuses.** Workers AI is still `unverified_live` — the
gateway path is proven against a fake binding with the same
interface; the first live call waits for the owner's test deploy.
The meta-muse track is still `unconfigured` (no key; paid budget
0 USD). No client application consumes the Brain API yet — it is
proven by the Miniflare suite (102 tests), not by a live app.

## CORE (CF-11): the talking assistant, joined into this application

Owner correction 2026-12-15: CORE is built **inside this
application** — same Worker, same D1, same API keys and
organizations. (A standalone `~/workspace/core` build was started
in parallel and cancelled; ignore it.) The product name in the UI
and prompts is exclusively **CORE**. Version `0.11.0-cf11-core`,
migration `0012_core.sql`.

- **PWA**: `GET /` serves the CORE shell (dark pro-tool, Polish):
  conversation (text + browser Web Speech pl-PL, barge-in button,
  live provider/model badge, filler phrases), counter (agents,
  minutes), integration manager, memory & logs, settings. The API
  key is entered in Settings and kept in the browser's
  localStorage. Assets are embedded in `src/coreweb.ts` (no assets
  binding in this edition — see docs/CLOUDFLARE_ARCHITECTURE.md
  §14 for the named deviation from a `public/` layout).
- **Sessions**: `CoreBrainDO` (SQLite Durable Object, one per
  session) holds live state; turns mirror into D1 `core_turns`.
  Without the binding, the named D1 fallback serves sessions
  (`session_engine: 'd1_fallback'` in responses).
  - `POST /v1/core/sessions` `{mode: 'text'|'voice'}` → 201 (402
    when the minutes balance is exhausted)
  - `POST /v1/core/sessions/:id/turns` `{text, tool_call?,
    provider?}` → `{reply, provider, model, attempts,
    filler_phrase, tool_result, minutes_remaining}`
  - `POST /v1/core/sessions/:id/barge-in` → cancels the current
    generation; its answer is discarded, never appended
  - `POST /v1/core/sessions/:id/end` → charges minutes once,
    emits the summary event
  - Session end → `core-events-queue` (or the D1 outbox + inline
    processing when unbound) → explicit user statements
    ("Zapamiętaj: …", "Ustaliliśmy: …") land in `brain_memories`
    with provenance `session_summary`.
- **Model chain**: preferred provider → Groq → Mistral →
  Workers AI → OpenRouter (free Muse Ember only, last resort;
  Gemini excluded by owner decision 2026-12-15 — the free tier
  may not serve EEA users and trains on submitted content),
  failover on 429/5xx/timeout/unconfigured, every call
  through the CF-8 egress gateway with a fresh CF-7 policy
  decision. Set the secrets to enable providers:
  `wrangler secret put GROQ_API_KEY` / `MISTRAL_API_KEY` /
  `OPENROUTER_API_KEY`. Without them those providers report
  `unconfigured` and the chain moves on; Workers AI stays
  `unverified_live` until the first post-deploy call.
- **Minutes & agents**: one CORE agent = **99 PLN gross/month**
  with **two minute pools: 60 landline + 60 mobile minutes**
  (CF-12; `POST /v1/core/agents` buys another agent and adds
  60+60; `GET /v1/core/balance` shows both pools). Every session
  has a `call_type` (declared at start, or defaulted from the
  channel: voice → mobile, text → landline); the balance check
  and the hard 402 apply PER POOL. Charged after sessions (real
  time, rounded up, exactly once, recorded per pool in the
  ledger). **Add-on pack** (`POST /v1/core/minute-packs`): at
  most **300 minutes for 49 PLN gross = 200 mobile + 100
  landline**, two sub-pools consumed only after the agent pools.
  Payments are `payment_unconfigured` — activation is manual and
  labelled; no Stripe charge is pretended.
- **Integrations**: `POST /v1/core/integrations` registers a tool
  (`app_key` `*` or own application, `tool_name`, JSON Schema
  `parameters`, `endpoint_url`, `method`, `filler_phrase`,
  `async_queue_after`, `timeout_ms`). Auth is registered ONLY as
  `auth_secret_name` — the NAME of a Worker secret (e.g.
  `wrangler secret put CRM_API_TOKEN`); raw header values are
  refused. Calls run exclusively through the egress gateway's
  `callIntegration` (registered endpoints only, SSRF rules, audit
  before connecting), parameters are schema-validated before any
  call, and every call is logged in `core_tool_calls`
  (`GET /v1/core/tool-calls`). Direct call:
  `POST /v1/core/integrations/:id/call` `{params}`.
- **Voice**: `POST /v1/core/voice/transcribe` (multipart `file`)
  uses the verified Groq Whisper endpoint through the gateway;
  without `GROQ_API_KEY` it answers 503 `unconfigured` and the PWA
  uses browser recognition. Server-side TTS is `unconfigured` —
  speech output is the browser's synthesis, labelled as such.
- **Scopes**: CORE routes use `core:read` / `core:write` (plus
  `brain:memory:read` for the memory view). All data stays
  organization-scoped, like every other surface in this edition.

## DREAMS + Mission Control (CF-9) and the full PWA

APP_VERSION `0.12.0-cf9-pwa`. Migration `0013_dreams.sql`.

- **Nightly consolidation**: a second Cron Trigger (`30 1 * * *`)
  starts DREAMS; the handler refuses to run outside 01:00–05:00
  Europe/Warsaw. Eight deterministic sections (memory, people,
  failures, forecasts, budgets, integrations, audit, alerts) write
  PROPOSALS ONLY (`dream_items`). Decide via
  `POST /v1/dreams/items/:id/decide` — an audited decision that
  executes nothing and points at the existing gated path.
  Morning briefs (`morning_briefs`) dispatch on the 15-minute
  cron after 07:00 Warsaw; without VAPID they wait as
  `push_unconfigured`. The push payload is generic — no brief
  content ever leaves in a payload.
- **Approvals**: `GET /v1/approvals` (alias `/api/approvals`) and
  `POST /v1/approvals/:id/resolve` (alias under `/api/`) merge
  gated integration calls (integrations created with
  `requires_approval: true` park as `awaiting_approval`) and
  mission steps awaiting approval (read-through; resolve runs the
  CF-7 GUARDIAN gate and resumes the workflow).
- **Mission Control**: `GET /v1/mission-control` — read-only
  aggregates (pyramid, budgets, forecasts, egress, CORE minutes,
  DREAMS, watch) with per-section `has_data`.
- **Telephony status**: `GET /v1/core/telephony` — without a
  registered telephony integration it answers
  `telephony_unconfigured`; with one, it returns that
  integration's real logged calls. Nothing is simulated.

### The PWA in `public/`

```
public/
  index.html    the shell (all views)
  app.js        the whole cockpit logic
  style.css     dark pro-tool theme
  manifest.json name CORE, display standalone, theme #0b0e13
  sw.js         cache core-shell-v2; skips /v1/*, /api/*, non-GET, WS
  icon.svg      served icon (PNG icons stay local-only)
scripts/build-public.mjs   embeds public/ into src/public-assets.ts
```

Run `node scripts/build-public.mjs` after editing anything in
`public/` — the Worker serves the generated module from routes
(`/`, `/app.js`, `/style.css`, `/manifest.json`, `/sw.js`,
`/icon.svg`), not from a Workers Assets binding (the test harness
builds a single esbuild module; the public paths are identical
either way, so an Assets binding can replace the routes at deploy
time without URL changes).

## Improvement package (CF-12)

APP_VERSION `0.13.0-cf12`. Migration `0014_cf12.sql`.

- **Minutes, two pools**: per agent 60 landline + 60 mobile
  minutes (see the CORE section above); the add-on pack is at
  most 300 minutes for 49 PLN gross (200 mobile + 100 landline),
  consumed after the agent pools. `GET /v1/core/minute-packs`
  lists packs; `POST` buys one (`payment_unconfigured`, manual).
- **Function calling**: chat turns offer the model the
  organization's registered integrations (plus the read-only
  internal `core_account_status` tool) in the provider's native
  tools format; schema validation precedes any call,
  `requires_approval` parks calls in `pending_approvals`, results
  continue the turn (max 3 iterations), and turn responses report
  `tools_used`. Workers AI answers with the named degradation
  `tools_unsupported`.
- **D1 write governor + retention**: application writes are
  counted against `D1_WRITES_DAILY_LIMIT` (default 90 000);
  70/90% thresholds audit once per day and show in Mission
  Control; at 100% only deferrable writes (watch snapshots) are
  refused with `d1_write_budget_exhausted` — the minutes ledger
  and audit chain are never refused. The DREAMS `retention`
  section prunes snapshots and ended-session transcripts past
  `RETENTION_DAYS` (default 90) and archives verified audit-chain
  prefixes into `audit_archive_segments` before pruning them.
- **Presets**: `GET /v1/core/presets` lists the seeded templates
  (`calendar_ics`, `crm_generic`, `telephony_status`);
  `POST /v1/core/presets/:key/activate` activates one with the
  owner's endpoint/secret NAME. Missing requirements leave the
  integration `unconfigured` — visible, not callable (409) —
  until completed via `POST /v1/core/integrations/:id/configure`.

## LUMEN visual identity (CF-13)

The PWA's visual layer, in the owner's house style (from SALDO:
"light passing through a ledger"), adapted to CORE. UI/UX only —
no API, logic or migration changes; `APP_VERSION 0.14.0-cf13-lumen`.

- **The living brain-signal line** is CORE's signature: a thin
  luminous line (canvas) in the Command Centre header and in
  Mission Control, drawn by `buildSignalShape` in `public/app.js`
  — a pure, deterministic function of the real Mission Control
  aggregate (pyramid activity: missions running, findings open,
  approvals waiting; FORECAST quality as 1 − mean Brier over
  settled forecasts). The same data always draws the same line;
  no data draws a flat, dim line with a named empty state. The
  pulse runs only while something is actually running and the
  tab is visible; it is refreshed wherever the app already
  refreshes (boot, after a turn, Mission Control refresh).
- **Light instead of colour**: graphite base (`#0b0e13`), meaning
  carried by brightness and glow. Key numbers glow; alerts flash
  warm (minutes pool ≤ 15% / header pill ≤ 10%, pending approvals,
  the budgets card when the D1 governor reaches `alert_90` or
  `exhausted`); the serving provider is a point of light — bright
  for the primary, warm when the turn arrived via failover (from
  the router's attempts list).
- **Numbers like sculpture**: the counters (minute pools, agent
  count, n × 99 zł) are large, light, tabular figures; labels
  step back.
- **Glass depth**: cards are translucent layers with a lit top
  edge over the data; a decided action (approval resolved, DREAMS
  proposal decided) shows a **light seal** naming the audit record.
- **Motion with light physics**: view changes sweep like a beam
  (fast, slightly elastic). `prefers-reduced-motion` disables
  transitions and the pulse (static line); high contrast — the
  Settings toggle (persisted as `core_hc`) or
  `prefers-contrast: more` — replaces glow with thicker lines and
  outlines (`body.hc`). Text contrast stays ≥ 4.5:1.
- The manifest keeps `theme_color #0b0e13`; the icon is the
  signal-line motif; the service worker cache is
  `core-shell-v3-lumen`.

## Numbers — automated provisioning (CF-15)

CORE buys and renews its own phone numbers through **Zadarma**
(the only compared provider with a real order API and free on-net
calls; see `docs/CF14_TELEPHONY_HALONET_DESIGN.md`). One main
number per organization (`core_main`), optionally one per person
(`user_did`), automatic renewal before expiry.

- Secrets: `ZADARMA_API_KEY` + `ZADARMA_API_SECRET` (Worker
  secrets, from Zadarma → Settings → Integrations and API). Not
  set = `unconfigured`: registry/settings/approvals work, no order
  executes.
- Safety: buying is a financial action — orders park in
  Potwierdzenia (`pending_approvals`, kind `number_order`) by
  default and execute exactly once on approval; a monthly budget
  cap (settings) re-imposes approval on unknown/over-cap costs;
  dedupe + a conditional claim make double buys impossible.
- API: `GET /v1/core/numbers`, `PUT /v1/core/numbers/settings`,
  `GET /v1/core/numbers/catalog`, `POST /v1/core/numbers/orders`,
  `POST /v1/core/numbers/provision-person`,
  `POST /v1/core/numbers/sync`, `POST /v1/core/numbers/renew`.
  Renewals also run nightly as the DREAMS `numbers` section.
- All provider traffic is the signed `provider_api` egress class
  (src/egress.ts `callZadarmaApi`); the signature lives only
  there. Status: `unverified_live` until the owner's Zadarma
  account exists and a first real number is bought.

## Admin console (CF-16)

The PWA's "Panel admina" view:

- **Improvement prompts**: type a directive; it is recorded in
  `admin_prompts`, a configured chat model drafts a plan, and you
  approve/reject. Approval executes nothing — it queues the
  directive for the gated build pipeline (the decide response says
  `executed: false`). API: `GET/POST /v1/admin/prompts`,
  `POST /v1/admin/prompts/:id/decide`.
- **Zadarma credential vault**: paste the API key + secret in the
  panel instead of setting Worker secrets. Stored AES-GCM
  encrypted in D1 (key derived by HKDF from the `PEOPLE_HMAC_KEY`
  Worker secret — without it the vault is `vault_unconfigured`).
  Resolution order: Worker secrets first, then the vault. Values
  are never displayed back; status shows source + last 4 chars.
  API: `GET/PUT/DELETE /v1/admin/credentials/zadarma`.

## llmOptimizer (CF-17)

`src/llm-optimizer.ts` owns the model pool config (free/paid,
list prices per 1M tokens, daily caps), usage telemetry and
aggregates (migration 0020: `llm_usage_events`,
`llm_usage_daily`, `llm_runs`), the per-run agent guard
(max steps / max cost, `stopped_limit`), the chat router's
pool-margin skip and error-streak circuit breaker, and the
opt-in paid fallback (Gemini Flash-Lite;
`LLM_PAID_FALLBACK_ENABLED=1`, budgets
`LLM_PAID_BUDGET_DAILY_USD` / `LLM_PAID_BUDGET_MONTHLY_USD`,
defaults $1 / $10). Panel: `GET /v1/admin/llm-optimizer` and
the "Optymalizator LLM" card in the admin view.

## LEARN + CONTEXT (CF-18)

`src/learn.ts` runs the hourly learning cycle (migration 0021:
`learn_cycles`, `context_pack_log`): WATCH review → structured
`person_fact` evidence in findings becomes people facts via
the people gate (sensitive/low-confidence → owner proposals) →
the hour's delta. `src/context.ts` assembles the per-turn
context pack (brief → learn deltas → per-question retrieval →
live counters, ~1600-token budget, source-tagged, sensitive
facts excluded) used by both chat turn paths. Design:
`../../docs/CF18_LEARN_CONTEXT_DESIGN.md`.

## Reliability layer wired (CF-10) + LUMEN ULTIMATE voice presence (CF-19)

CF-10 is no longer just the pushed foundation (migrations
0017–0019, `reliability.ts`, `consensus.ts`): the wiring is built.
`src/incidents.ts` adds regression cases born from resolved
failures (deduped by fingerprint), a regression set whose default
runner replays the anti-repeat gate, incidents with a hard close
rule (no preventive rule / linked case / reasoned accepted-risk =
refusal), and shadow→canary rollouts with automatic rollback on
regression or a critical error (promotion is human-only).
`qualityReport` folds chain verification, calibration drift,
stale failures without cases, lowered autonomy and open incidents
into one exceptions report. Seams: the mission step executor stops
on the kill switch and applies the autonomy ladder before every
model step (`draft_only` stamps its output); Brain `failure`
feedback opens an incident and burns error budget; the learning
proposal approval gate now also requires a clean regression run;
DREAMS has an eleventh section, `quality`. API: `/v1/reliability/*`
(summary, kill-switch, resolutions, incidents, regression,
claims/verify); the admin PWA shows the reliability card. The chat
sanitizer additionally strips provider-key prefixes (`nvapi-`,
`AIza`, `sk-`, `ghp_`…) regardless of length.

CF-19 gives the PWA its own named style (LUMEN ULTIMATE: the
living brain-signal line, light typography, glass depth) and a
voice dock pinned to the bottom of EVERY view — the app is never
covered, conversation happens alongside the panels. Deterministic
Polish commands (`src/voice-commands.ts`: wake word, call intent,
view switching, balance / approvals / learning status spoken from
live APIs) run before a normal chat turn. The owner voice profile
(`src/voice-profile.ts`, migration 0022) recognizes the owner by
idiolect — the fingerprint of how they speak, learned from STT
transcripts only (audio is never stored). Voice BIOMETRICS stay
`unconfigured`: no connected free provider offers a speaker-
embedding model, and the API says so in `biometric_status`.

## Ecosystem registration + welcome tutorial (CF-21 "DZIEŃ DOBRY")

CORE is the identity home of the ecosystem
(`docs/ECOSYSTEM_IDENTITY.md`): one account, registered once,
works in CORE, SALDO and HALO. The start of every ecosystem app
has the same order — (1) registration, (2) the step-by-step
tutorial, (3) the application — and CF-21 builds that workflow in
CORE as the standard the other apps adopt.

Registration (migration `0024_ecosystem.sql`, `src/accounts.ts`)
has TWO modes, chosen in plain language ("Zakładam konto jako:
firma / osoba prywatna"):

- **Entity (jdg / spolka / fundacja):** contract fields + NIP.
  After the NIP is typed, the form auto-fills name and address
  from GUS BIR (REGON) and checks the VAT white list
  (`src/gus.ts` — the SALDO pattern ported: SOAP session, full
  report, parsers; every call leaves through the egress gateway
  only). Without a configured `GUS_BIR_KEY` the endpoint answers
  the honest `gus_unconfigured` and the form finishes manually —
  no invented data, ever.
- **Private person (consumer):** in NO business registry, so no
  auto-fill applies — a full manual form (name, home address in
  parts, optional correspondence address, e-mail, phone) with an
  OPTIONAL PESEL field that explains at the field why it is asked.

Both modes collect the legal-package consents with the document
version recorded per consent (`ecosystem_consents`): Regulamin +
privacy (RODO) for everyone, the AI clause for entities, and the
withdrawal-instruction acknowledgement for private persons;
marketing is always separate and optional. Passwords are PBKDF2
hashes; sessions are `eco_` tokens stored only as hashes; each
account gets a personal API key (the raw key never leaves the
server) and three active AppLinks (core/saldo/halo). Sign-in
with Google/Apple is DESIGNED (buttons slot + status field) but
`unconfigured` — OAuth is not wired in this increment and the UI
says so instead of pretending.

The welcome tutorial ("Samouczek", `view-tutorial`) walks a new
user through chat → the phone button → approvals → "Więcej" →
the "RODO i prawo" tab, in plain language, carrying the
ecosystem message (CORE is the base; SALDO and HALO stand on
it). It can be skipped and resumed from "Więcej"; progress is
stored on the account. HALO adds its own number gate AFTER this
tutorial (ecosystem contract §3a) — that step belongs to HALO,
not to CF-21.
The flow has one deliberate seam for CF-22: a separate
**greeting state** (`view-greeting`, `#greetingMoment`) sits
between registration success and the tutorial — static in CF-21;
the WOW welcome animation (UI_SYSTEM.md §11, the signature line
connecting SALDO–CORE–HALO) mounts there in CF-22. Login never
passes through the greeting; it is a one-time welcome moment.

## Test plan + number top-up + monthly minute renewal (CF-23)

The owner's test offer (2026-12-15), built only after the
economics were verified on Zadarma's official price list —
`core-media/CF23_ANALIZA.md` (verdict: viable ONLY with Polish
geographic numbers on Zadarma's ANNUAL billing in a shared,
sequentially reused pool; at monthly billing every test loses
3,03 PLN):

- **Test plan (`src/testplan.ts`, migration `0025_test_plan.sql`):**
  15 PLN gross one-time for 30 days. The organization talks to
  CORE with no agent bought (`requireMinutes` admits an active
  test; its sessions settle as overage against the empty pools),
  under a hard cap of **30 AI queries per Warsaw day** — chat and
  voice turns counted together in `core_query_usage`, enforced
  before every turn on both engines (DO + D1 fallback) as a 429
  `test_daily_query_limit` naming the way out (the full agent).
  The number is filed into the CF-15 workflow at activation
  (approval/budget gates untouched; without Zadarma keys the
  status stays `telephony_unconfigured`). Endpoints:
  `GET/POST /v1/core/test`, `POST /v1/core/test/checkout`.
- **Learning consent:** the test is not free partly because CORE
  learns from conversations — stated in the product copy and
  collected as a SEPARATE, voluntary flag on the plan row. Without
  it the test works identically, but `runLearnCycle` skips the
  organization (`skipped_no_learning_consent`) until it buys a
  full agent.
- **Top-up (`POST /v1/core/test/topup[/checkout]`):** 5 PLN gross
  = **+7 days** of test and number validity. The analysis shows
  5 PLN does NOT cover a month of number rental (7 PLN annual /
  14 PLN monthly at Zadarma), so the product never promises a
  month; if the extension crosses the number's paid period, a
  CF-15 `prolong` order is filed through the usual gates.
- **Stripe:** kinds `test` / `test_topup` ride the same
  webhook-only activation (consent travels in the Checkout
  metadata); per-kind configuration (`STRIPE_PRICE_TEST`,
  `STRIPE_PRICE_TEST_TOPUP` — live products/prices created
  2026-12-15, see `docs/DEPLOY_KEYS_CHECKLIST.md`). Without
  `STRIPE_SECRET_KEY` everything stays `payment_unconfigured`.
- **Monthly renewal, now true in code:** agent minute pools
  count charges only from the start of the current Warsaw
  calendar month (`warsawMonthStartIso` in `src/core.ts`) — the
  pools renew on the 1st, as the subscription copy (PWA Licznik,
  help, and the Stripe "CORE — Agent" description, updated via
  the Stripe API) says. The one-time pack counts all-time: it
  never renews and never expires.
- **WOW + mini guide (UI_SYSTEM.md §11, moment 14):** a REAL
  number assignment materializes on the CORE signal line — the
  line draws itself, the digits appear one by one (`#wowNumber`,
  pure CSS/SVG, once per purchase via a localStorage baseline,
  `prefers-reduced-motion` = static). The 3-step mini guide
  ("wybierasz numer → zatwierdzasz zakup → numer działa") sits in
  the purchase flow (Potwierdzenia + the test card) and in Pomoc.

## Evidence integrations — Tavily + Firecrawl (DOWODY)

Owner directive 2026-12-16: „dodać API w workflow CORE".
Migration `0035_evidence_integrations.sql`. No version bump in
this increment (it lands on top of the in-flight 0.34.0 tree).

- **Registry presets, not new entities**: `evidence_tavily`
  (tool `evidence_search`, POST `https://api.tavily.com/search`)
  and `evidence_firecrawl` (tool `evidence_extract`, POST
  `https://api.firecrawl.dev/v2/scrape` — API v2 only; v1 was
  retired by the provider and answers HTTP 410). Both are
  ordinary CF-12 presets: they ride the existing egress gateway
  (audit-first, Bearer from the named Worker secret, CF-27
  circuit breaker per integration) and the tool-call ledger.
  Their endpoints are fixed, so the template carries
  `endpoint_url` in `config_json` and activation falls back to
  it — the owner supplies only the secret NAME.
- **The EVIDENCE mission step** (`agent_id: 'EVIDENCE'`,
  `src/evidence.ts` + `src/missions.ts`): search -> optional
  extraction of the top sources -> ONE evidence package with
  citations (`[n] title — url`) stored as the step output, so
  VERIFY counts it as source evidence and REPORT/model steps
  read it as prior context. Template `evidence-brief` v1:
  plan -> evidence -> verify -> report.
- **Honest degradation**: no integration, an `unconfigured`
  activation, a missing Worker secret, an open breaker or an
  exhausted free tier all return `degraded: true` with a named
  `missing`/`errors` list; the mission continues WITHOUT
  external sources and nothing is fabricated. A provider
  failure never fails the mission.
- **Free-tier caps, accounted deterministically**: Tavily
  1 000 credits/month (basic search 1, advanced 2), Firecrawl
  1 000 credits/month (1 per scrape). The cap lives in the
  preset config (`monthly_credit_cap`) and is counted from the
  `core_tool_calls` ledger (`monthToDateCredits` in
  `src/evidence.ts`); a call that would cross the cap is
  skipped and the package degrades with
  `free_quota_exhausted`.
- **Data policy guard**: Tavily stores queries and may train
  on them, so every query passes `screenEvidenceQuery` first —
  an e-mail-shaped token or a 9+ digit run (PESEL/phone) blocks
  the query, and the blocked text is never echoed into any
  output. Firecrawl fetches only public URLs returned by the
  search (or named by the step input).
- **Activation (owner, Cloudflare panel)**: Workers & Pages ->
  `core` -> Settings -> Variables and Secrets -> add secrets
  `TAVILY_API_KEY` and `FIRECRAWL_API_KEY` (the same values as
  pasted into Muse's vault — the vault is one-way, the Worker
  cannot read it). Then activate per organization:
  `POST /v1/core/presets/evidence_tavily/activate` with
  `{"auth_secret_name": "TAVILY_API_KEY"}` and likewise
  `evidence_firecrawl` with `FIRECRAWL_API_KEY`. Until then the
  integrations report `unconfigured` and evidence steps degrade
  honestly. Tests: `test/evidence.test.ts` (fixture HTTP
  provider; unconfigured paths, package with citations, data
  screen, credit cap, breaker, both mission outcomes).
