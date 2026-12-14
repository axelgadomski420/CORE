# @radar/cloudflare — RADAR Cloudflare edition (slices CF-1 + CF-2 + CF-3 + CF-4)

The monitoring heart and the mission engine of RADAR as a single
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

## Watch target grammar (CF-4 types)

| type | `target_ref` | requests/check | content |
|---|---|---|---|
| `sejm` | `"10"` (term) or `"10/71"` (term/proceeding) | 2 | term: votings index (last 25 sitting days) + latest proceeding title/dates/agenda text; proceeding: agenda + every voting with yes/no/abstain counts |
| `dane-gov-pl` | `"dataset:313"` (bare `"313"` normalized) or a search query | 1 | dataset: structured fields (title/modified/resource_modified/resources/formats — volatile download counters excluded); query: top 25 by `-modified`, `<mark>` highlights stripped |
| `github` | `"owner/repo"` or `"owner/repo#releases\|#commits\|#issues\|#repo"` (a pasted repo URL is normalized) | 3, or 1 with a feed suffix | releases (tag/date), commits (sha7/date/first message line — author e-mail never stored), open issues (PRs filtered out), or repo metadata |

Targets are validated and normalized at creation (400 `invalid_target`
on malformed input); GitHub watches additionally require
`schedule_minutes >= 15`.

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

The test suite (`test/worker.test.ts`, 45 tests: 15 CF-1 + 12 CF-2 +
8 CF-3 + 10 CF-4) runs on the Miniflare v5 API: the Worker is constructed with
the config-based `workers[].config` options (typed `env` binding
objects — D1, plus the CF-2 `durable-object` and `workflow` bindings
pointing at the Worker's own `config.exports` — and an inline module
manifest built by esbuild into `.test-dist`, with
`cloudflare:workers` kept external), D1 is reached through
`mf.getD1Database('DB')` with migrations 0001–0005 applied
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
migration header).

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
