#!/usr/bin/env python3
"""CORE Cloudflare deploy through the Muse connector (no wrangler token).

Pipeline (proven 2026-12-15, first production deploy):
  1. Build:  npx wrangler deploy --dry-run --minify --outdir /tmp/core-dist-min
  2. Stage:  the bundle (~520 KB) exceeds the connector CLI's 128 KB
             single-argument limit, so it is base64-chunked (90 000
             chars, bound as D1 params — inlined literals hit D1's
             100 KB statement limit) into a scratch table
             `deploy_chunks` in the app database itself.
  3. Ship:   one execute call reads the chunks back, decodes, PUTs
             the Worker script with full binding metadata, then
             DROPs the scratch table.
Account: 905d45c83393e29b74162929307dcee7 (axelgadomski@icloud.com)
D1 `core`: 98b7752e-799e-44f8-93b9-18cfa1f720d8
Queues: core-push e6ec646e74f140078775f981ea8d810e,
        core-events-queue 7d68623a83a748b780ee7ead2de07656
        (+ DLQs core-push-dlq, core-events-dlq)
Live: https://core.axelgadomski.workers.dev
Cron: only "*/15 * * * *" fits the account's Free limit (5 triggers
account-wide, 4 used by other projects). DREAMS runs folded into
the */15 branch since CF-20 (runDreamsNight is idempotent per
(org, run_date) and refuses outside the Warsaw 01:00-05:00 window).
Secrets already set: PEOPLE_HMAC_KEY, VAPID_PRIVATE_KEY_JWK,
STRIPE_WEBHOOK_SECRET. ASSEMBLE LESSON (CF-21, 2026-12-15): the
script PUT rejects secret_text bindings copied from the settings
GET (10021: text required, values are unreadable by design) —
OMIT secret_text bindings from the PUT metadata instead: the
API preserves existing secrets when their bindings are omitted
(verified on a throwaway probe script, then on production:
all secrets intact after the CF-21 deploy).
Owner keys: see docs/DEPLOY_KEYS_CHECKLIST.md.
"""
import base64
import json
import subprocess
import sys

ACCOUNT = "905d45c83393e29b74162929307dcee7"
DB = "98b7752e-799e-44f8-93b9-18cfa1f720d8"
BUNDLE = sys.argv[1] if len(sys.argv) > 1 else "/tmp/core-dist-min/index.js"


def run(code: str) -> str:
    args = json.dumps({"code": code, "account_id": ACCOUNT})
    r = subprocess.run(
        ["/opt/hatch/bin/cloudflare", "execute", "--arguments-json", args],
        capture_output=True, text=True,
    )
    out = r.stdout or r.stderr
    if '"isError":true' in out:
        raise SystemExit(f"execute failed: {out[:600]}")
    return out


def main() -> None:
    data = open(BUNDLE, "rb").read()
    b64 = base64.b64encode(data).decode()
    chunks = [b64[i:i + 90_000] for i in range(0, len(b64), 90_000)]
    run(f"""async () => {{
      await cloudflare.request({{ method: "POST", path: `/accounts/${{accountId}}/d1/database/{DB}/query`, body: {{ sql: "CREATE TABLE IF NOT EXISTS deploy_chunks (idx INTEGER PRIMARY KEY, data TEXT NOT NULL)" }} }});
      await cloudflare.request({{ method: "POST", path: `/accounts/${{accountId}}/d1/database/{DB}/query`, body: {{ sql: "DELETE FROM deploy_chunks" }} }});
      return {{ ok: true }};
    }}""")
    for i, ch in enumerate(chunks):
        run(f"""async () => {{
          const r = await cloudflare.request({{ method: "POST", path: `/accounts/${{accountId}}/d1/database/{DB}/query`, body: {{ sql: "INSERT INTO deploy_chunks (idx, data) VALUES (?, ?)", params: [{i}, {json.dumps(ch)}] }} }});
          return {{ chunk: {i}, success: r.success }};
        }}""")
        print(f"chunk {i + 1}/{len(chunks)}")
    print("staged; now run the assemble step with the CURRENT binding")
    print("metadata (bindings change rarely — copy from the last deploy")
    print("and update APP_VERSION). See git history of this file's first")
    print("version in the 2026-12-15 deploy session for the full snippet.")


if __name__ == "__main__":
    main()
