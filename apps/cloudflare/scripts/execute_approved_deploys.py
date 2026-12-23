#!/usr/bin/env python3
"""execute_approved_deploys.py — RĘCE trybu „CORE decyduje —
Muse wykonuje" (CF-34, src/cloudflare-deploy.ts).

CORE (Worker) NIE trzyma tokenu Cloudflare: sejf Muse jest
jednokierunkowy, a właściciel niczego więcej nie wkleja
(korekta właściciela 2026-12-23 14:35). Podział ról:

  - CORE waliduje propozycję deployu, parkuje ją w D1
    (cloudflare_deploy_packages) i bramkuje akceptacją
    właściciela (pending_approvals, kind 'cloudflare_deploy').
    Akceptacja oznacza paczkę jako 'approved' — i na tym władza
    CORE się kończy.
  - TEN SKRYPT, uruchamiany w środowisku Muse, jest
    wykonawcą: czyta paczki 'approved', weryfikuje ich treść
    wobec hasha sha256 zatwierdzonego przez właściciela,
    wykonuje deploy naprawdę (GET settings celu -> PUT skryptu
    multipart; bindingi niesekretowe przenoszone 1:1 jak
    w ship_core_cf.py, sekrety nietknięte) i zapisuje wynik
    z powrotem do rejestru CORE.

Transport: wyłącznie cf_deploy (bezpośrednie API Cloudflare,
zastępnik połączenia custom.cloudflare-token z sejfu) — droga
bez kart, ZERO wywołań /opt/hatch/bin/cloudflare.
Obowiązujące poświadczenie deployu to custom.cloudflare-token
(token właściciela z 2026-12-22, na którym stoi cała procedura
deployu bez kart). Pozostałe warianty NIE działają jako
poświadczenie kontowe: cloudflare-core/core2/core3 mają zakres
tylko strefowy, custom.cloudflare-global nie zawiera Global
API Key (błąd 6103), a droga custom.cloudflare-tokens jest
zamknięta (błąd 1001).

Użycie:
  execute_approved_deploys.py [--dry-run]

--dry-run tylko listuje paczki 'approved' (nazwa, hash, rozmiar)
— bez wywołań API celu i bez zapisów.
"""
import argparse
import hashlib
import json
import re
import sys
import time
import uuid

sys.path.insert(0, "/home/hatch/workspace/saldo-deploy")
import cf_deploy  # noqa: E402

ACCOUNT = cf_deploy.ACCOUNT
DB = "98b7752e-799e-44f8-93b9-18cfa1f720d8"  # D1 `core` (jak ship_core_cf.py)
SCRIPT_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9-]*$")
MODE = "core_decides_claude_executes"


def log(msg):
    print(f"[cf-deploy-exec] {msg}", flush=True)


def now_iso():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def settle_package(pkg, status, execution):
    """Zapis wyniku do rejestru CORE: status paczki + czyszczenie
    treści skryptu + execution_json na wierszu akceptacji."""
    cf_deploy.d1(
        DB,
        "UPDATE cloudflare_deploy_packages SET status = ?, script_text = '', updated_at = ? WHERE id = ?",
        [status, now_iso(), pkg["id"]],
    )
    cf_deploy.d1(
        DB,
        "UPDATE pending_approvals SET status = ?, execution_json = ?, updated_at = ? WHERE id = ?",
        [status, json.dumps(execution), now_iso(), pkg["approval_id"]],
    )


def deploy_one(pkg):
    name = pkg["script_name"]
    if not SCRIPT_NAME_RE.match(name or ""):
        return "failed", {"mode": MODE, "stage": "execution_failed",
                          "error_code": "bad_script_name", "script_name": name}
    digest = hashlib.sha256(pkg["script_text"].encode()).hexdigest()
    if digest != pkg["content_sha256"]:
        # Wykonawca wdraża WYŁĄCZNIE bajty, które właściciel
        # zatwierdził — niezgodność hasha = paczka nie rusza.
        return "failed", {"mode": MODE, "stage": "execution_failed",
                          "error_code": "package_hash_mismatch", "script_name": name}
    s, sdata = cf_deploy.call("GET", f"/accounts/{ACCOUNT}/workers/scripts/{name}/settings")
    if s != 200 or not sdata.get("success"):
        return "failed", {"mode": MODE, "stage": "execution_failed",
                          "error_code": "settings_read_failed", "http_status": s,
                          "script_name": name}
    st = sdata.get("result") or {}
    bindings = [b for b in (st.get("bindings") or []) if b.get("type") != "secret_text"]
    metadata = {"main_module": "index.js", "bindings": bindings,
                "compatibility_date": st.get("compatibility_date")}
    if st.get("compatibility_flags"):
        metadata["compatibility_flags"] = st["compatibility_flags"]
    if st.get("usage_model"):
        metadata["usage_model"] = st["usage_model"]
    boundary = "----cfexec" + uuid.uuid4().hex
    body = b""
    body += f"--{boundary}\r\nContent-Disposition: form-data; name=\"metadata\"\r\nContent-Type: application/json\r\n\r\n".encode()
    body += json.dumps(metadata).encode() + b"\r\n"
    body += f"--{boundary}\r\nContent-Disposition: form-data; name=\"index.js\"; filename=\"index.js\"\r\nContent-Type: application/javascript+module\r\n\r\n".encode()
    body += pkg["script_text"].encode() + b"\r\n"
    body += f"--{boundary}--\r\n".encode()
    s, rdata = cf_deploy.call("PUT", f"/accounts/{ACCOUNT}/workers/scripts/{name}",
                              body, content_type=f"multipart/form-data; boundary={boundary}")
    if s != 200 or not rdata.get("success"):
        return "failed", {"mode": MODE, "stage": "execution_failed",
                          "error_code": "deploy_http_error", "http_status": s,
                          "errors": (rdata.get("errors") or [])[:3], "script_name": name}
    result = rdata.get("result") or {}
    return "executed", {"mode": MODE, "stage": "executed",
                        "executor": "scripts/execute_approved_deploys.py",
                        "script_name": name, "http_status": s,
                        "deployment_id": result.get("deployment_id") or result.get("id"),
                        "executed_at": now_iso()}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()
    rows = cf_deploy.d1_rows(
        DB,
        "SELECT id, approval_id, script_name, script_text, content_sha256, byte_size "
        "FROM cloudflare_deploy_packages WHERE status = 'approved' ORDER BY created_at ASC",
    )
    log(f"paczki 'approved' do wykonania: {len(rows)}")
    done = failed = 0
    for pkg in rows:
        label = f"{pkg['script_name']} sha256={pkg['content_sha256'][:12]}… bytes={pkg['byte_size']}"
        if a.dry_run:
            log(f"dry-run: {label}")
            continue
        status, execution = deploy_one(pkg)
        settle_package(pkg, status, execution)
        if status == "executed":
            done += 1
            log(f"executed: {label}")
        else:
            failed += 1
            log(f"failed: {label} ({execution.get('error_code')})")
    print(json.dumps({"ok": True, "mode": MODE, "approved_found": len(rows),
                      "executed": done, "failed": failed, "dry_run": a.dry_run}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
