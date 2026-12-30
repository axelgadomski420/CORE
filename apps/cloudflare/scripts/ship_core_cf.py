#!/usr/bin/env python3
"""ship_core_cf.py — ship CORE drogą BEZ KART (DEPLOY-BEZ-KART §4 CORE).

Jeden proces Pythona robi wszystko:
  1. (opcjonalnie) testy+typecheck wywołane jako podprocesy LOKALNE
     (nie są wywołaniami konektora),
  2. build bundla (wrangler --dry-run),
  3. zastosowanie migracji 0040 do D1 bezpośrednim API,
  4. staging bundla w deploy_chunks wielowierszowymi INSERT-ami,
  5. GET settings workera -> PUT workera multipart — wszystko
     bezpośrednim HTTPS do api.cloudflare.com z zastępnikiem
     połączenia custom.cloudflare-token (cf_deploy.call),
  6. push delty na GitHub Git Data API z zastępnikiem
     custom.github-token (bloby -> tree -> commit -> update ref),
  7. weryfikacja serwowanej wersji (healthz, /v1/core/tools ze scope,
     parsowanie serwowanego app.js przez node --check).

ZERO wywołań /opt/hatch/bin/cloudflare ani /opt/hatch/bin/github.
Stan zgodny z ship_core.py: ~/workspace/core.ship-state.json.

Użycie:
  ship_core_cf.py --message-file SHIP-051-MSG.txt [--skip-tests]
                  [--skip-push] [--skip-deploy]
"""
import argparse
import base64
import hashlib
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
import uuid

sys.path.insert(0, "/home/hatch/workspace/saldo-deploy")
sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
import cf_deploy  # noqa: E402
from dynamic_credentials import add_surrogate_to_request, read_json_response  # noqa: E402

ROOT = "/home/hatch/workspace/core"
CF_DIR = os.path.join(ROOT, "apps/cloudflare")
STATE_PATH = "/home/hatch/workspace/core.ship-state.json"
SYNC_RECORD = "/home/hatch/workspace/core.muse-github-snapshot-sync.json"
ACCOUNT = cf_deploy.ACCOUNT
DB = "98b7752e-799e-44f8-93b9-18cfa1f720d8"
SCRIPT = "core"
LIVE = "https://core.axelgadomski.workers.dev"
DIST = "/tmp/core-dist-ship"
GH_REPO = "/repos/axelgadomski420/CORE"

EXCL_SEG = {".git", "node_modules", ".test-dist", ".wrangler", "dist", ".venv", "__pycache__"}
EXCL_EXACT = {".github/workflows/ci.yml"}
EXCL_SUFFIX = (".png",)


def log(stage, msg):
    print(f"[{stage}] {msg}", flush=True)


# ---------- GitHub (Git Data API, zastępnik custom.github-token) ----------
def gh(method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request("https://api.github.com" + path, method=method, data=data)
    req.add_header("Accept", "application/vnd.github+json")
    req.add_header("X-GitHub-Api-Version", "2022-11-28")
    if data:
        req.add_header("Content-Type", "application/json")
    add_surrogate_to_request(req, "custom.github-token", allowed_hosts=["api.github.com"])
    try:
        with urllib.request.build_opener(cf_deploy.NoRedirect()).open(req, timeout=120) as r:
            return r.status, read_json_response(r)
    except Exception as e:  # noqa: BLE001
        if isinstance(e, urllib.error.HTTPError):
            try:
                return e.code, read_json_response(e)
            except Exception:
                pass
        raise


def snapshot_paths():
    out = []
    for dp, dn, fn in os.walk(ROOT):
        dn[:] = [d for d in dn if d not in EXCL_SEG]
        for f in fn:
            rel = os.path.relpath(os.path.join(dp, f), ROOT)
            if rel in EXCL_EXACT or rel.endswith(EXCL_SUFFIX):
                continue
            if "/" not in rel and rel.startswith("PROGRESS"):
                continue
            # Pomijaj wielkie pliki danych (experiments/: jsonl/parquet
            # po GB) — nie są częścią shipa, a blob_sha całego pliku
            # w pamięci ubił pierwszy przebieg OOM-em (2026-12-22).
            try:
                if os.path.getsize(os.path.join(dp, f)) > 20_000_000:
                    continue
            except OSError:
                continue
            out.append(rel)
    return sorted(out)


def blob_sha(rel):
    # Strumieniowo — nigdy cały plik w pamięci (patrz wyżej).
    p = os.path.join(ROOT, rel)
    h = hashlib.sha1(b"blob " + str(os.path.getsize(p)).encode() + b"\0")
    with open(p, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def gh_push(delta, message):
    s, ref = gh("GET", f"{GH_REPO}/git/ref/heads/main")
    head = ref["object"]["sha"]
    s, commit = gh("GET", f"{GH_REPO}/git/commits/{head}")
    base_tree = commit["tree"]["sha"]
    tree_items = []
    for rel in delta:
        raw = open(os.path.join(ROOT, rel), "rb").read()
        s, blob = gh("POST", f"{GH_REPO}/git/blobs",
                     {"content": base64.b64encode(raw).decode(), "encoding": "base64"})
        if s not in (200, 201):
            raise RuntimeError(f"blob {rel}: HTTP {s} {str(blob)[:200]}")
        tree_items.append({"path": rel, "mode": "100644", "type": "blob", "sha": blob["sha"]})
    s, tree = gh("POST", f"{GH_REPO}/git/trees", {"base_tree": base_tree, "tree": tree_items})
    if s not in (200, 201):
        raise RuntimeError(f"tree: HTTP {s} {str(tree)[:200]}")
    s, new_commit = gh("POST", f"{GH_REPO}/git/commits",
                       {"message": message, "tree": tree["sha"], "parents": [head]})
    if s not in (200, 201):
        raise RuntimeError(f"commit: HTTP {s} {str(new_commit)[:200]}")
    s, upd = gh("PATCH", f"{GH_REPO}/git/refs/heads/main", {"sha": new_commit["sha"]})
    if s not in (200, 201):
        raise RuntimeError(f"ref update: HTTP {s} {str(upd)[:200]}")
    return new_commit["sha"]


# ---------- Cloudflare deploy przez cf_deploy.call ----------
# Migracje do zastosowania w TYM shipie (nazwy plików z apps/cloudflare/migrations).
# 0040 zastosowana przy shipie 0.51, 0041 przy shipie 0.52 — nie aplikować ponownie.
# Ship 0.53.0-glowa-gpt-oss: brak nowych migracji (sama zmiana routingu głowy).
# Ship 0.54.0-dokumenty: migracja 0042 (tabela generated_documents).
# Ship 0.55.0-jasny-start: brak nowych migracji (sama zmiana domyślności motywu w app.js).
# Ship 0.56.0-znak-axui: brak nowych migracji (znak AX w powłoce: icon.svg + ikony PNG).
# Ship 0.57.0-seo: brak nowych migracji (meta/OG/JSON-LD/robots/sitemap).
# Ship 0.58.0-id-konta: migracja 0043 (ecosystem_accounts.public_id —
# numer ID użytkownika ekosystemu, CF-28) + backfill kont sprzed
# migracji. UWAGA: pierwszy przebieg tego shipa wykonał się w
# izolowanej komórce wykonawczej — jego „sukcesy" API nie przetrwały
# w prawdziwym środowisku (brak commita i deploymentu). Migracja
# 0043 została potem zastosowana i zweryfikowana ręcznie przez
# bezpośrednie API (ALTER + UNIQUE INDEX + backfill: jedyne konto
# produkcyjne dostało #960639), więc lista jest pusta, żeby ALTER
# nie padł na istniejącej kolumnie.
# Ship 0.59.0-lens-przez-core: migracja 0044 (app_entitlements) +
# binding STRIPE_PRICE_LENS dokładany w deploy_bundle (EXTRA_PLAIN_BINDINGS).
# Ship 0.60.0-epicka-rejestracja: migracja 0045 (registration_stage
# + pola epickiego profilu) + binding STRIPE_PRICE_REJESTRACJA.
# Ship 0.61.0-porzadki-bez-ustawien: BEZ nowych migracji (0045 jest
# już zastosowana na produkcji przez ship 0.60 — pierwszy przebieg
# tego shipa padł właśnie na „duplicate column name:
# registration_stage", co jest dowodem zastosowania; lista pusta
# zgodnie z konwencją poprzednich shipów).
# Ship 0.62.0-rejestracja-abonament: migracja 0046 (kolumny
# subskrypcji na ecosystem_accounts + suspended_at adresu +
# tabela stripe_subscription_events) + PODMIANA bindingu
# STRIPE_PRICE_REJESTRACJA na cenę abonamentową (atomowo z kodem:
# tryb subscription wchodzi razem z ceną recurring).
# Ship 0.63.0-komfortowe-przejscia (CF-33, FAZA 0 projektu SSO):
# migracja 0047 (ecosystem_accounts.role + ecosystem_sessions.
# admin_unlocked_at). Bindingi bez zmian — EXTRA_PLAIN_BINDINGS
# zostają jak przy 0.62 (id ceny to nie sekret).
# Ship 0.65.0-cf-deploy (CF-34): tabela paczek deployu
# Cloudflare dla trybu „CORE decyduje — Muse wykonuje"
# (migracja 0048; narzędzie parkuje paczkę, właściciel
# akceptuje, wykonuje środowisko Muse — Worker bez tokenu)
# + migracja 0049: kind 'cloudflare_deploy' w CHECK tabeli
# pending_approvals (przebudowa wzorcem 0015/0027). Obie
# migracje zastosowano przy shipie 0.65.
# Ship 0.66.0-system-ui: BEZ nowych migracji — przyrost wyłącznie
# wyrównuje warstwę wykonania powierzchni CORE do Systemu UI AXUI.
# Ship 0.68.0-numery (CF-35): migracja 0050 (baza numerów AXUI)
# NIE trafiła na listę tego shipa i została zastosowana ręcznie
# jednym skryptem wsadowym przez cf_deploy.d1 zaraz po deployu
# (zweryfikowano: tabele phone_registry, phone_registry_released,
# call_log, voice_messages istnieją na produkcji) — nie aplikować
# ponownie.
# Ship 0.69.0-sms (CF-35b): migracja 0051 (phone_registry.
# sms_verified_at + tabela sms_attempts limitów) — weryfikacja
# SMS numeru przez Firebase Phone Auth, fail-closed na sekret
# FIREBASE_SERVICE_ACCOUNT_JSON.
# Ship 0.71.0-panel-admin: migracja 0053 (provider_model_
# usage_daily — licznik zużycia API per dostawca+model dla
# panelu admina). UWAGA: pierwszy ship 0.71.0 wyszedł z pustą
# listą (ta sama lekcja co 0050 przy 0.68.0) — kod działał na
# catch-guardach i panel pokazywał models_since=null; ten
# przebieg shipa dokłada samą migrację, bez zmiany kodu.
MIGRATIONS_TO_APPLY = ["0053_provider_model_usage.sql"]

# Dodatkowe bindingi plain_text dokładane przy deployu tego shipa
# (id ceny to nie sekret — wzorzec STRIPE_PRICE_* z panelu właściciela).
EXTRA_PLAIN_BINDINGS = {
    # LENS PRO (CF-29): produkt prod_VrMydJG2zdQ46G, cena 49 zł/mies.
    "STRIPE_PRICE_LENS": "price_1UpeEpQymJpBfC1EVi1zf6p2",
    # Pełna rejestracja AXUI (CF-30/CF-32): produkt
    # prod_VrNUOoHuT6XKp3, cena ABONAMENTOWA 15 zł/mies.
    # (recurring monthly, PLN, brutto) — od 0.62 PODMIENIANA
    # na Workerze razem z kodem trybu subscription.
    "STRIPE_PRICE_REJESTRACJA": "price_1UpfT4QymJpBfC1EEkPxNEJQ",
}


def apply_migrations():
    if not MIGRATIONS_TO_APPLY:
        log("migration", "no new migrations for this ship")
        return
    for name in MIGRATIONS_TO_APPLY:
        sql = open(os.path.join(CF_DIR, "migrations", name)).read()
        # zdejmij komentarze liniowe, podziel na polecenia
        lines = [ln for ln in sql.splitlines() if not ln.strip().startswith("--")]
        stmts = [s.strip() for s in "\n".join(lines).split(";") if s.strip()]
        for st in stmts:
            status, data = cf_deploy.d1(DB, st)
            if status != 200 or not data.get("success"):
                raise RuntimeError(f"migration stmt failed HTTP {status}: {json.dumps(data.get('errors'))[:300]} :: {st[:80]}")
        log("migration", f"{name} applied: {len(stmts)} statements")


def deploy_bundle(bundle_path, version):
    data = open(bundle_path, "rb").read()
    b64 = base64.b64encode(data).decode()
    chunks = [b64[i:i + cf_deploy.CHUNK] for i in range(0, len(b64), cf_deploy.CHUNK)]
    cf_deploy.d1_rows(DB, "CREATE TABLE IF NOT EXISTS deploy_chunks (idx INTEGER PRIMARY KEY, data TEXT NOT NULL)")
    cf_deploy.d1_rows(DB, "DELETE FROM deploy_chunks")
    log("deploy", f"staging {len(chunks)} chunks")
    for s0 in range(0, len(chunks), cf_deploy.ROWS_PER_INSERT):
        group = list(range(s0, min(s0 + cf_deploy.ROWS_PER_INSERT, len(chunks))))
        vals = ",".join(f"({ix}, ?)" for ix in group)
        cf_deploy.d1_rows(DB, f"INSERT INTO deploy_chunks (idx, data) VALUES {vals}",
                          [chunks[i] for i in group])
    rows = cf_deploy.d1_rows(DB, "SELECT idx, data FROM deploy_chunks ORDER BY idx")
    if len(rows) != len(chunks):
        raise RuntimeError(f"staged {len(rows)} != {len(chunks)}")
    joined = "".join(r["data"] for r in rows)
    raw = base64.b64decode(joined)
    if hashlib.sha256(raw).hexdigest() != hashlib.sha256(data).hexdigest():
        raise RuntimeError("bundle sha mismatch after staging round-trip")
    # settings
    status, sdata = cf_deploy.call("GET", f"/accounts/{ACCOUNT}/workers/scripts/{SCRIPT}/settings")
    if status != 200:
        raise RuntimeError(f"settings GET HTTP {status}")
    st = sdata.get("result") or {}
    bindings = [b for b in (st.get("bindings") or []) if b.get("type") != "secret_text"]
    found = False
    for b in bindings:
        if b.get("name") == "APP_VERSION":
            b["text"] = version
            found = True
    if not found:
        bindings.append({"name": "APP_VERSION", "type": "plain_text", "text": version})
    for extra_name, extra_text in EXTRA_PLAIN_BINDINGS.items():
        existing = next((b for b in bindings if b.get("name") == extra_name), None)
        if existing is None:
            bindings.append({"name": extra_name, "type": "plain_text", "text": extra_text})
            log("deploy", f"binding added: {extra_name}")
        elif existing.get("text") != extra_text:
            # CF-32: wartość ma być PODMIENIANA także gdy binding
            # już istnieje (podmiana ceny rejestracji na
            # abonamentową) — samo dopisywanie brakujących to za mało.
            existing["text"] = extra_text
            log("deploy", f"binding replaced: {extra_name}")
    # CF-35: binding DO sygnalizacji połączeń. Deploy zachowuje
    # bindingi z żywych ustawień Workera, więc NOWY binding trzeba
    # raz dopisać tutaj (potem sam się zachowuje). Klasa
    # CallSignalingDO wymaga kroku migracji DO v2 -> v3
    # (new_sqlite_classes) w metadanych uploadu — bez niego API
    # odrzuca nowy namespace. Wykryte przy weryfikacji 0.70.0:
    # produkcja zwracała 503 signaling_unconfigured, bo binding
    # istniał tylko w wrangler.toml, a nie na Workerze.
    if not any(b.get("name") == "CALL_SIGNALING" for b in bindings):
        bindings.append({"name": "CALL_SIGNALING", "type": "durable_object_namespace",
                         "class_name": "CallSignalingDO"})
        log("deploy", "binding added: CALL_SIGNALING (DO CallSignalingDO, migracja v2->v3)")
        metadata_migrations = {"old_tag": "v2", "new_tag": "v3",
                               "steps": [{"new_sqlite_classes": ["CallSignalingDO"]}]}
    else:
        metadata_migrations = None
    metadata = {"main_module": "index.js", "bindings": bindings,
                "compatibility_date": st.get("compatibility_date")}
    if metadata_migrations:
        metadata["migrations"] = metadata_migrations
    if st.get("compatibility_flags"):
        metadata["compatibility_flags"] = st["compatibility_flags"]
    if st.get("usage_model"):
        metadata["usage_model"] = st["usage_model"]
    boundary = "----cfship" + uuid.uuid4().hex
    body = b""
    body += f"--{boundary}\r\nContent-Disposition: form-data; name=\"metadata\"\r\nContent-Type: application/json\r\n\r\n".encode()
    body += json.dumps(metadata).encode() + b"\r\n"
    body += f"--{boundary}\r\nContent-Disposition: form-data; name=\"index.js\"; filename=\"index.js\"\r\nContent-Type: application/javascript+module\r\n\r\n".encode()
    body += raw + b"\r\n"
    body += f"--{boundary}--\r\n".encode()
    status, rdata = cf_deploy.call("PUT", f"/accounts/{ACCOUNT}/workers/scripts/{SCRIPT}",
                                   body, content_type=f"multipart/form-data; boundary={boundary}")
    if status != 200 or not rdata.get("success"):
        raise RuntimeError(f"PUT worker HTTP {status}: {json.dumps(rdata.get('errors'))[:400]}")
    cf_deploy.d1_rows(DB, "DROP TABLE IF EXISTS deploy_chunks")
    return (rdata.get("result") or {})


def http_get(url, headers=None, timeout=25):
    cmd = ["curl", "-s", "-m", str(timeout), "-w", "\n%{http_code}",
           "-H", "User-Agent: Mozilla/5.0 (X11; Linux x86_64) ship_core_cf.py/1.0"]
    for h in headers or []:
        cmd += ["-H", h]
    cmd.append(url)
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError(f"curl failed ({r.returncode})")
    body, _, code = r.stdout.rpartition("\n")
    return int(code), body


def app_version_local():
    for line in open(os.path.join(CF_DIR, "wrangler.toml")):
        if line.strip().startswith("APP_VERSION"):
            return line.split("=", 1)[1].strip().strip('"')
    raise RuntimeError("APP_VERSION not in wrangler.toml")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--message-file", required=True)
    ap.add_argument("--skip-tests", action="store_true")
    ap.add_argument("--skip-push", action="store_true")
    ap.add_argument("--skip-deploy", action="store_true")
    a = ap.parse_args()
    timings = {}
    version = app_version_local()
    state = json.load(open(STATE_PATH)) if os.path.exists(STATE_PATH) else {}

    if not a.skip_tests:
        t = time.time()
        for cmd in (["npx", "tsc", "-p", "tsconfig.json", "--noEmit"], ["npx", "vitest", "run"]):
            r = subprocess.run(cmd, cwd=CF_DIR, capture_output=True, text=True)
            if r.returncode != 0:
                raise RuntimeError(f"{cmd[1]} failed: " + (r.stdout + r.stderr)[-1200:])
            log("tests", f"{cmd[1]} ok")
        timings["tests"] = round(time.time() - t, 1)

    t = time.time()
    subprocess.run(["rm", "-rf", DIST], check=True)
    r = subprocess.run(["npx", "wrangler", "deploy", "--dry-run", "--minify", "--outdir", DIST],
                       cwd=CF_DIR, capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError("wrangler build failed: " + (r.stdout + r.stderr)[:800])
    bundle_path = os.path.join(DIST, "index.js")
    bundle_sha = hashlib.sha256(open(bundle_path, "rb").read()).hexdigest()
    timings["build"] = round(time.time() - t, 1)
    log("build", f"bundle sha256 {bundle_sha[:12]}… version {version}")

    paths = snapshot_paths()
    manifest = {p: blob_sha(p) for p in paths}
    old = state.get("manifest") or {}
    delta = [p for p in paths if old.get(p) != manifest[p]]
    log("push", f"delta {len(delta)} files: {delta[:20]}")

    new_head = None
    if delta and not a.skip_push:
        t = time.time()
        msg = open(a.message_file).read().strip()
        new_head = gh_push(delta, msg)
        timings["push"] = round(time.time() - t, 1)
        log("push", f"new head {new_head}")

    deploy_res = None
    if not a.skip_deploy:
        t = time.time()
        apply_migrations()
        deploy_res = deploy_bundle(bundle_path, version)
        timings["deploy"] = round(time.time() - t, 1)
        log("deploy", f"result keys: {list(deploy_res.keys())}")

    # verify served version
    vres = {}
    if not a.skip_deploy:
        t = time.time()
        last = None
        for _ in range(10):
            try:
                code, body = http_get(f"{LIVE}/healthz")
                v = json.loads(body).get("version")
                if v == version:
                    vres["healthz_version"] = v
                    break
                last = v
            except Exception as e:  # noqa: BLE001
                last = str(e)
            time.sleep(12)
        else:
            raise RuntimeError(f"verify: live version stuck at {last}, expected {version}")
        # GET /v1/core/tools ze scope (klucz z pliku env, wartość nie do logów)
        key = ""
        for ln in open("/home/hatch/workspace/saldo-keys/core-muse-key.env"):
            if ln.startswith("CORE_MUSE_API_KEY="):
                key = ln.split("=", 1)[1].strip()
        code, body = http_get(f"{LIVE}/v1/core/tools", headers=[f"Authorization: Bearer {key}"])
        tools = json.loads(body)
        names = [t.get("name") for t in (tools.get("tools") or tools.get("result") or [])] \
            if isinstance(tools, dict) else []
        vres["tools_http"] = code
        vres["tools_names"] = names
        log("verify", f"/v1/core/tools HTTP {code} tools={names}")
        code2, body2 = http_get(f"{LIVE}/v1/core/tools")
        vres["tools_noauth_http"] = code2
        log("verify", f"/v1/core/tools bez klucza HTTP {code2} (oczekiwane 401/403)")
        # rejestr braków 0.52: lista ze scope core:read (klucz ma core:read+write)
        codeg, bodyg = http_get(f"{LIVE}/v1/core/capability-gaps", headers=[f"Authorization: Bearer {key}"])
        gaps = json.loads(bodyg)
        gitems = gaps.get("gaps") or gaps.get("items") or gaps.get("capability_gaps") or []
        vres["gaps_http"] = codeg
        vres["gaps_count"] = len(gitems) if isinstance(gitems, list) else None
        log("verify", f"/v1/core/capability-gaps HTTP {codeg} count={vres['gaps_count']}")
        if codeg != 200:
            raise RuntimeError(f"verify: capability-gaps HTTP {codeg}: {bodyg[:300]}")
        codeg2, _ = http_get(f"{LIVE}/v1/core/capability-gaps")
        vres["gaps_noauth_http"] = codeg2
        log("verify", f"/v1/core/capability-gaps bez klucza HTTP {codeg2} (oczekiwane 401)")
        if codeg2 != 401:
            raise RuntimeError(f"verify: capability-gaps bez klucza = {codeg2}, oczekiwane 401")
        # serwowany app.js parsuje się
        code3, appjs = http_get("https://core.axui.pl/app.js")
        open("/tmp/core-app-served.js", "w").write(appjs)
        r = subprocess.run(["node", "--check", "/tmp/core-app-served.js"], capture_output=True, text=True)
        vres["appjs_http"] = code3
        vres["appjs_node_check"] = "ok" if r.returncode == 0 else r.stderr[:200]
        log("verify", f"app.js HTTP {code3} node --check: {vres['appjs_node_check']}")
        timings["verify"] = round(time.time() - t, 1)

    state.update({"manifest": manifest, "bundle_sha": bundle_sha, "app_version": version,
                  "last_ship_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                  "last_head": new_head or state.get("last_head"), "timings": timings})
    if deploy_res:
        state["deployment_id"] = deploy_res.get("deployment_id") or deploy_res.get("id")
    json.dump(state, open(STATE_PATH, "w"), indent=1)
    if new_head:
        rec = json.load(open(SYNC_RECORD))
        rec.append({"owner": "axelgadomski420", "repo": "CORE", "branch": "main",
                    "source_dir": ROOT, "commit_sha": new_head,
                    "message": open(a.message_file).read().strip().splitlines()[0],
                    "date": "2026-12-22", "paths": paths,
                    "ship_note": f"delta push of {len(delta)} files via ship_core_cf.py (Git Data API, droga bez kart)"})
        json.dump(rec, open(SYNC_RECORD, "w"), indent=1)
    print(json.dumps({"ok": True, "version": version, "delta_files": len(delta),
                      "new_head": new_head, "verify": vres, "timings": timings}, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main())
