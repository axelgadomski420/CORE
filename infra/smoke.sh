#!/usr/bin/env bash
# RADAR — post-deploy smoke check (Stage 9).
#
#   ./infra/smoke.sh https://radar.example.com            # via reverse proxy
#   ./infra/smoke.sh http://localhost:8080 http://localhost:4000
#
# $1 = BASE_URL of the web origin (PWA). $2 = API_URL (defaults to BASE_URL,
# which is correct when nginx proxies /v1, /healthz and /readyz to the API —
# see infra/nginx-web.conf). Exits non-zero on the first failing group and
# prints one line per check. Read-only: no logins, no writes.
set -u

BASE_URL="${1:?usage: smoke.sh <BASE_URL> [API_URL]}"
API_URL="${2:-$BASE_URL}"
failures=0

check() {
  # $1 name, $2 expected status, $3 url, $4 required body substring (optional)
  local name="$1" want="$2" url="$3" needle="${4:-}"
  local body status
  body="$(curl -s -w '\n%{http_code}' --max-time 15 "$url" 2>/dev/null)"
  status="$(printf '%s' "$body" | tail -n1)"
  body="$(printf '%s' "$body" | sed '$d')"
  if [ "$status" != "$want" ]; then
    echo "FAIL $name: HTTP $status (want $want) $url"
    failures=$((failures + 1))
    return
  fi
  if [ -n "$needle" ] && ! printf '%s' "$body" | grep -qF "$needle"; then
    echo "FAIL $name: body missing '$needle' $url"
    failures=$((failures + 1))
    return
  fi
  echo "ok   $name"
}

check "healthz (liveness, version+commit)" 200 "$API_URL/healthz" '"status":"ok"'
check "readyz (db + migrations current)" 200 "$API_URL/readyz" '"status":"ready"'
check "PWA homepage" 200 "$BASE_URL/" '<title>RADAR'
check "PWA manifest" 200 "$BASE_URL/manifest.webmanifest" '"short_name":"RADAR"'
check "API route without auth is 401" 401 "$API_URL/v1/status/providers"

if [ "$failures" -gt 0 ]; then
  echo "SMOKE FAILED: $failures check(s)"
  exit 1
fi
echo "SMOKE PASSED"
