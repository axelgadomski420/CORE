#!/usr/bin/env python3
"""ship_core.py — szybka wysyłka CORE: testy -> push delta na GitHub ->
deploy na Cloudflare -> weryfikacja na żywo. Jeden przebieg, raport czasów.

Droga (udowodniona pomiarami 2026-12-15, patrz
~/workspace/proactivity/SZYBKA-WYSYLKA-github-cloudflare.md):
  * GitHub: /opt/hatch/bin/github push-files ma semantykę NADPISANIA
    (overlay) — commit buduje na bieżącym head i zmienia tylko podane
    pliki (próba: push 1 pliku, drzewo 312 plików nietknięte). Dlatego
    wysyłamy wyłącznie deltę treściową (git blob SHA-1 lokalnie vs
    manifest z poprzedniego shipa), nie pełny snapshot.
  * Cloudflare: konektor `cloudflare execute` ma latencję 7-90 s na
    wywołanie i odrzuca wywołania RÓWNOLEGŁE O TEJ SAMEJ TREŚCI
    ("equivalent connector write is already running"), ale wywołania
    o różnej treści idą równolegle (3 szt. w ~11 s). Chunki bundla
    (110 000 znaków base64; limit argumentu CLI ~128 KB zweryfikowany
    na 115 119 B) ładujemy więc równolegle po 4, a składanie
    (settings -> odfiltrowanie secret_text -> PUT multipart -> DROP
    deploy_chunks) to JEDNO wywołanie. Sekretów PUT nie wysyła:
    API zachowuje istniejące sekrety, gdy ich bindingi są pominięte
    (lekcja CF-21, błąd 10021).
  * Pominięcia: gdy hash bundla i wersja na żywo zgadzają się ze
    stanem po poprzednim shipie, deploy jest pomijany (0 wywołań);
    gdy delta GitHub jest pusta, push jest pomijany.

Stan: ~/workspace/core.ship-state.json (poza repo): manifest
{path: blob_sha} po ostatnim pushu, sha256 bundla po ostatnim
deployu, ostatni deployment_id i version_id (rollback).

Rollback: ship_core.py --rollback  (deployment na poprzedni
version_id ze stanu, 100%).

Użycie:
  ship_core.py --message-file MSG.txt [--skip-tests] [--skip-push]
               [--skip-deploy] [--dry-run]
"""
import argparse
import concurrent.futures
import hashlib
import json
import os
import subprocess
import sys
import time
import urllib.request

ROOT = "/home/hatch/workspace/core"
CF_DIR = os.path.join(ROOT, "apps/cloudflare")
STATE_PATH = "/home/hatch/workspace/core.ship-state.json"
SYNC_RECORD = "/home/hatch/workspace/core.muse-github-snapshot-sync.json"
ACCOUNT = "905d45c83393e29b74162929307dcee7"
DB = "98b7752e-799e-44f8-93b9-18cfa1f720d8"
SCRIPT = "core"
LIVE = "https://core.axelgadomski.workers.dev"
DIST = "/tmp/core-dist-ship"
CHUNK = 110_000
PARALLEL = 4

EXCL_SEG = {".git", "node_modules", ".test-dist", ".wrangler", "dist", ".venv", "__pycache__"}
EXCL_EXACT = {".github/workflows/ci.yml"}
EXCL_SUFFIX = (".png",)


def log(stage, msg):
    print(f"[{stage}] {msg}", flush=True)


def timed(stage, fn):
    t = time.time()
    out = fn()
    dt = time.time() - t
    log(stage, f"done in {dt:.1f}s")
    return out, dt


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
            out.append(rel)
    return sorted(out)


def blob_sha(rel):
    data = open(os.path.join(ROOT, rel), "rb").read()
    return hashlib.sha1(b"blob " + str(len(data)).encode() + b"\0" + data).hexdigest()


def cf_execute(code, timeout=600):
    args = json.dumps({"code": code, "account_id": ACCOUNT})
    r = subprocess.run(
        ["/opt/hatch/bin/cloudflare", "execute", "--arguments-json", args],
        capture_output=True, text=True, timeout=timeout,
    )
    out = r.stdout or r.stderr or ""
    if '"isError":true' in out or "Error:" in out[:200]:
        raise RuntimeError(f"cloudflare execute failed: {out[:500]}")
    inner = json.loads(out)
    return json.loads(inner["content"][0]["text"])


def stage_chunk(i, chunk):
    code = f"""async () => {{
      const r = await cloudflare.request({{ method: "POST", path: `/accounts/${{accountId}}/d1/database/{DB}/query`, body: {{ sql: "INSERT INTO deploy_chunks (idx, data) VALUES (?, ?)", params: [{i}, {json.dumps(chunk)}] }} }});
      return {{ chunk: {i}, success: r.success }};
    }}"""
    last = None
    for attempt in range(3):
        try:
            res = cf_execute(code)
            if res.get("success"):
                return i
            last = res
        except Exception as e:  # noqa: BLE001
            last = e
        time.sleep(5 * (attempt + 1))
    raise RuntimeError(f"chunk {i} failed after retries: {last}")


def deploy_bundle(bundle_path, version):
    data = open(bundle_path, "rb").read()
    import base64
    b64 = base64.b64encode(data).decode()
    chunks = [b64[i:i + CHUNK] for i in range(0, len(b64), CHUNK)]
    cf_execute(f"""async () => {{
      // staging-init v2 (2026-12-16): treść wywołania różni się
      // komentarzem od v1 — konektor deduplikuje identyczne zapisy,
      // a osierocony zapis v1 z przerwanego shipa blokował deploy.
      await cloudflare.request({{ method: "POST", path: `/accounts/${{accountId}}/d1/database/{DB}/query`, body: {{ sql: "CREATE TABLE IF NOT EXISTS deploy_chunks (idx INTEGER PRIMARY KEY, data TEXT NOT NULL)" }} }});
      await cloudflare.request({{ method: "POST", path: `/accounts/${{accountId}}/d1/database/{DB}/query`, body: {{ sql: "DELETE FROM deploy_chunks" }} }});
      return {{ ok: true, init: 2 }};
    }}""")
    log("deploy", f"staging {len(chunks)} chunks x {CHUNK} chars, parallel x{PARALLEL}")
    with concurrent.futures.ThreadPoolExecutor(PARALLEL) as ex:
        list(ex.map(lambda ic: stage_chunk(*ic), enumerate(chunks)))
    assemble = f"""async () => {{
      const q = async (sql) => (await cloudflare.request({{ method: "POST", path: `/accounts/${{accountId}}/d1/database/{DB}/query`, body: {{ sql }} }}));
      const rows = (await q("SELECT idx, data FROM deploy_chunks ORDER BY idx")).result[0].results;
      const b64 = rows.map(r => r.data).join("");
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const s = await cloudflare.request({{ method: "GET", path: `/accounts/${{accountId}}/workers/scripts/{SCRIPT}/settings` }});
      const st = s.result;
      const bindings = (st.bindings || []).filter(b => b.type !== "secret_text");
      // APP_VERSION MUSI pochodzić z lokalnego wrangler.toml, nie
      // z żywych bindingów: żywy binding niesie POPRZEDNIĄ wersję
      // i deploy zachowywał ją w nieskończoność (shipy 0.35.0
      // i 0.36.0 utknęły na weryfikacji „live version stuck").
      // Poprawka 2026-12-18: podmieniamy tekst bindingu na
      // wersję tego przyrostu (albo dokładamy binding, gdyby
      // na produkcji go nie było).
      const APP_VER = {json.dumps(version)};
      for (const b of bindings) {{ if (b.name === "APP_VERSION") b.text = APP_VER; }}
      if (!bindings.some(b => b.name === "APP_VERSION")) bindings.push({{ name: "APP_VERSION", type: "plain_text", text: APP_VER }});
      const metadata = {{ main_module: "index.js", bindings, compatibility_date: st.compatibility_date }};
      if (st.compatibility_flags) metadata.compatibility_flags = st.compatibility_flags;
      if (st.usage_model) metadata.usage_model = st.usage_model;
      const fd = new FormData();
      fd.append("metadata", new Blob([JSON.stringify(metadata)], {{ type: "application/json" }}));
      fd.append("index.js", new Blob([bytes], {{ type: "application/javascript+module" }}), "index.js");
      const r = await cloudflare.request({{ method: "PUT", path: `/accounts/${{accountId}}/workers/scripts/{SCRIPT}`, body: fd }});
      await q("DROP TABLE IF EXISTS deploy_chunks");
      return {{ success: r.success, errors: r.errors, deployment_id: r.result && r.result.deployment_id, etag: r.result && r.result.etag, chunks: rows.length, bytes: bytes.length }};
    }}"""
    res = cf_execute(assemble)
    if not res.get("success"):
        raise RuntimeError(f"assemble PUT failed: {res}")
    return res


def http_get(url, timeout=20):
    # Weryfikacja chodzi przez curl, nie urllib: w tym środowisku
    # urllib dostaje od krawędzi Cloudflare 403 (domyślny User-Agent
    # Pythona) albo zamykane połączenia, a curl działa powtarzalnie
    # (lekcje z przebiegów shipa 2026-12-15). Jawny UA zostaje.
    r = subprocess.run(
        ["curl", "-s", "-m", str(timeout), "-w", "\n%{http_code}",
         "-H", "User-Agent: Mozilla/5.0 (X11; Linux x86_64) ship_core.py/1.0",
         "-H", "Accept: application/json,text/html;q=0.9,*/*;q=0.8", url],
        capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError(f"curl failed ({r.returncode}): {r.stderr[:200]}")
    body, _, code = r.stdout.rpartition("\n")
    return int(code), body


def live_version():
    _, body = http_get(f"{LIVE}/healthz")
    return json.loads(body).get("version")


def app_version_local():
    for line in open(os.path.join(CF_DIR, "wrangler.toml")):
        if line.strip().startswith("APP_VERSION"):
            return line.split("=", 1)[1].strip().strip('"')
    raise RuntimeError("APP_VERSION not found in wrangler.toml")


def rollback(state):
    vid = state.get("prev_version_id") or state.get("version_id")
    if not vid:
        raise SystemExit("no version_id in state to roll back to")
    res = cf_execute(f"""async () => {{
      const r = await cloudflare.request({{ method: "POST", path: `/accounts/${{accountId}}/workers/scripts/{SCRIPT}/deployments`, body: {{ strategy: "percentage", versions: [{{ version_id: "{vid}", percentage: 100 }}] }} }});
      return {{ success: r.success, errors: r.errors, id: r.result && r.result.id }};
    }}""")
    print(json.dumps(res, indent=1))
    return 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--message-file")
    ap.add_argument("--skip-tests", action="store_true")
    ap.add_argument("--skip-push", action="store_true")
    ap.add_argument("--skip-deploy", action="store_true")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--rollback", action="store_true")
    a = ap.parse_args()

    state = {}
    if os.path.exists(STATE_PATH):
        state = json.load(open(STATE_PATH))
    if a.rollback:
        return rollback(state)

    timings = {}
    version = app_version_local()

    # --- preflight: typecheck + tests + build ---
    if not a.skip_tests:
        def _tests():
            r = subprocess.run(["npx", "tsc", "-p", "tsconfig.json", "--noEmit"],
                               cwd=CF_DIR, capture_output=True, text=True)
            if r.returncode != 0:
                raise RuntimeError("typecheck failed: " + (r.stdout + r.stderr)[:800])
            r = subprocess.run(["npx", "vitest", "run"], cwd=CF_DIR,
                               capture_output=True, text=True)
            tail = (r.stdout + r.stderr)[-1500:]
            if r.returncode != 0:
                raise RuntimeError("vitest failed: " + tail)
            # The summary line is searched in the FULL output, not
            # the 1500-char tail: with 17 test files the tail window
            # can end after the summary (ship 042 crashed on this
            # with an IndexError after a green run). ANSI codes are
            # stripped so the match does not depend on coloring.
            import re as _re
            plain = _re.sub(r"\x1b\[[0-9;]*m", "", r.stdout + r.stderr)
            summaries = [ln for ln in plain.splitlines() if "Tests" in ln and "passed" in ln]
            log("tests", summaries[-1].strip() if summaries else "vitest ok (summary line not found)")
        _, timings["tests"] = timed("tests", _tests)

    def _build():
        subprocess.run(["rm", "-rf", DIST], check=True)
        r = subprocess.run(["npx", "wrangler", "deploy", "--dry-run", "--minify",
                            "--outdir", DIST], cwd=CF_DIR, capture_output=True, text=True)
        if r.returncode != 0:
            raise RuntimeError("wrangler build failed: " + (r.stdout + r.stderr)[:800])
        p = os.path.join(DIST, "index.js")
        data = open(p, "rb").read()
        return p, hashlib.sha256(data).hexdigest(), len(data)
    (bundle_path, bundle_sha, bundle_size), timings["build"] = timed("build", _build)
    log("build", f"bundle {bundle_size} B sha256 {bundle_sha[:12]}… APP_VERSION {version}")

    # --- github delta ---
    paths = snapshot_paths()
    manifest = {p: blob_sha(p) for p in paths}
    old_manifest = state.get("manifest") or {}
    delta = [p for p in paths if old_manifest.get(p) != manifest[p]]
    deleted = [p for p in old_manifest if p not in manifest]
    if deleted:
        log("push", f"WARNING: deleted files not handled by push_files: {deleted}")
    log("push", f"snapshot {len(paths)} files; delta {len(delta)} files")

    new_head = None
    if delta and not a.skip_push and not a.dry_run:
        if not a.message_file:
            raise SystemExit("delta non-empty: --message-file is required")
        paths_file = "/tmp/ship_paths.bin"
        with open(paths_file, "wb") as f:
            f.write(b"\0".join(p.encode() for p in delta) + b"\0")
        def _push():
            r = subprocess.run(
                ["/opt/hatch/bin/github", "push-files", "--owner", "axelgadomski420",
                 "--repo", "CORE", "--branch", "main",
                 "--message", open(a.message_file).read().strip(),
                 "--source-dir", ROOT, "--paths-file", paths_file],
                capture_output=True, text=True)
            out = r.stdout or r.stderr
            if '"ok":true' not in out:
                raise RuntimeError("push-files failed: " + out[:800])
            return json.loads(out)
        res, timings["push"] = timed("push", _push)
        txt = res["result"]["content"][0]["text"]
        new_head = json.loads(txt)["object"]["sha"]
        log("push", f"new head {new_head}")
    elif a.dry_run:
        log("push", "dry-run: push skipped")

    # --- deploy ---
    deploy_res = None
    lv = None
    try:
        lv = live_version()
    except Exception as e:  # noqa: BLE001
        log("deploy", f"live version check failed: {e}")
    if a.skip_deploy or a.dry_run:
        log("deploy", "skipped by flag/dry-run")
    elif state.get("bundle_sha") == bundle_sha and lv == version:
        log("deploy", f"skipped: bundle and live version already current ({version})")
        timings["deploy"] = 0.0
    else:
        deploy_res, timings["deploy"] = timed("deploy", lambda: deploy_bundle(bundle_path, version))
        log("deploy", f"deployment_id {deploy_res.get('deployment_id')}")

    # --- verify ---
    if not a.dry_run and not a.skip_deploy:
        def _verify():
            last = None
            for i in range(8):
                try:
                    v = live_version()
                    if v == version:
                        st, _ = http_get(f"{LIVE}/applink")
                        # /v1/core/status wymaga klucza API — bez niego
                        # zwraca 401 i pole version jest puste; klucz
                        # czytamy z pliku env łącznika core-admin
                        # (wartość nigdy nie trafia do logów).
                        key = ""
                        try:
                            for ln in open("/home/hatch/workspace/saldo-keys/core-muse-key.env"):
                                if ln.startswith("CORE_MUSE_API_KEY="):
                                    key = ln.split("=", 1)[1].strip()
                        except OSError:
                            pass
                        if key:
                            r = subprocess.run(
                                ["curl", "-s", "-m", "20",
                                 "-H", f"Authorization: Bearer {key}",
                                 f"{LIVE}/v1/core/status"],
                                capture_output=True, text=True)
                            ver2 = json.loads(r.stdout).get("version")
                        else:
                            ver2 = None
                        return {"healthz_version": v, "applink_http": st,
                                "status_version": ver2}
                    last = v
                except Exception as e:  # noqa: BLE001
                    last = str(e)
                time.sleep(15)
            raise RuntimeError(f"verify failed: live version stuck at {last}, expected {version}")
        vres, timings["verify"] = timed("verify", _verify)
        log("verify", json.dumps(vres))

    # --- persist state + sync record ---
    if not a.dry_run:
        state.update({
            "manifest": manifest,
            "bundle_sha": bundle_sha,
            "app_version": version,
            "last_ship_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "last_head": new_head or state.get("last_head"),
            "timings": timings,
        })
        if deploy_res:
            state["prev_version_id"] = state.get("version_id")
            state["deployment_id"] = deploy_res.get("deployment_id")
        json.dump(state, open(STATE_PATH, "w"), indent=1)
        if new_head:
            rec = json.load(open(SYNC_RECORD))
            rec.append({
                "owner": "axelgadomski420", "repo": "CORE", "branch": "main",
                "source_dir": ROOT, "commit_sha": new_head,
                "message": open(a.message_file).read().strip().splitlines()[0],
                "date": "2026-12-15", "paths": paths,
                "ship_note": f"delta push of {len(delta)} files via ship_core.py (overlay semantics verified)",
            })
            json.dump(rec, open(SYNC_RECORD, "w"), indent=1)
    print(json.dumps({"ok": True, "version": version, "delta_files": len(delta),
                      "new_head": new_head, "timings": timings}, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main())
