#!/usr/bin/env python3
"""setup_rejestracja_stripe.py — jednorazowa konfiguracja płatności
PEŁNEJ rejestracji konta AXUI (przyrost CORE 0.60.0, CF-30).

JEDEN przebieg robi wszystko naraz (zasada właściciela: jedna paczka):
  1. Stripe (konektor custom.stripe, klucz z sejfu przez surrogate,
     konto live Effdoa):
     - produkt "Pełna rejestracja konta AXUI" (metadata app=core,
       kind=pelna_rejestracja) — tworzony tylko, gdy brak;
     - cena 15,00 zł PLN brutto, one_time, tax_behavior=inclusive —
       tworzona tylko, gdy brak zgodnej aktywnej;
  2. Cloudflare (bezpośrednie API, token z sejfu — droga bez kart):
     - PATCH settings Workera `core`: zmienna plain_text
       STRIPE_PRICE_REJESTRACJA z price_id (wiązania z żywych
       settings, reszta — w tym sekrety — nietknięta);
     - weryfikacja settings po zmianie.
Wypisuje wyłącznie identyfikatory i statusy — żadnych sekretów.
"""
import json
import sys
import urllib.error
import urllib.parse
import urllib.request

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
sys.path.insert(0, "/home/hatch/workspace/saldo-deploy")
from dynamic_credentials import add_surrogate_to_request, read_json_response  # noqa: E402
import cf_deploy  # noqa: E402

STRIPE_CONN = "custom.stripe"
STRIPE_HOSTS = ["api.stripe.com"]
ACCOUNT = cf_deploy.ACCOUNT
SCRIPT = "core"
PRODUCT_NAME = "Pełna rejestracja konta AXUI"
PRICE_GROSZE = 1500
VAR_NAME = "STRIPE_PRICE_REJESTRACJA"


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("redirect refused")


def flatten(prefix, value, out):
    if value is None:
        return
    if isinstance(value, list):
        for i, item in enumerate(value):
            flatten(f"{prefix}[{i}]", item, out)
        return
    if isinstance(value, dict):
        for k, v in value.items():
            flatten(f"{prefix}[{k}]", v, out)
        return
    out.append((prefix, str(value)))


def stripe(method, path, params=None, idem=None):
    url = "https://api.stripe.com" + path
    data = None
    req = urllib.request.Request(url, method=method)
    if params is not None:
        pairs = []
        for k, v in params.items():
            flatten(k, v, pairs)
        data = urllib.parse.urlencode(pairs).encode()
        req.add_header("Content-Type", "application/x-www-form-urlencoded")
    if idem:
        req.add_header("Idempotency-Key", idem)
    add_surrogate_to_request(req, STRIPE_CONN, allowed_hosts=STRIPE_HOSTS)
    opener = urllib.request.build_opener(NoRedirect())
    try:
        with opener.open(req, data=data, timeout=60) as resp:
            return resp.status, read_json_response(resp)
    except urllib.error.HTTPError as e:
        try:
            return e.code, read_json_response(e)
        except Exception:
            return e.code, {}


def fail(msg):
    print(json.dumps({"ok": False, "error": msg}, ensure_ascii=False))
    sys.exit(1)


def main():
    out = {"ok": True}
    # --- Stripe: produkt (find-or-create po metadata kind) ---
    status, res = stripe("GET", "/v1/products?limit=100&active=true")
    if status != 200:
        fail(f"Stripe products list HTTP {status}: {json.dumps(res)[:200]}")
    product = None
    for p in res.get("data", []):
        md = p.get("metadata") or {}
        if md.get("app") == "core" and md.get("kind") == "pelna_rejestracja":
            product = p
            break
    if product is None:
        status, product = stripe("POST", "/v1/products", {
            "name": PRODUCT_NAME,
            "description": "Pełna rejestracja konta AXUI — jednorazowa aktywacja pełnego konta: adres imienazwisko@axui.pl, epicki profil i dostęp do aplikacji ekosystemu.",
            "metadata": {"app": "core", "kind": "pelna_rejestracja"},
        }, idem="core-pelna-rejestracja-product")
        if status != 200:
            fail(f"Stripe product create HTTP {status}: {json.dumps(product)[:200]}")
    out["product"] = product["id"]

    # --- Stripe: cena 15 zł one_time (find-or-create) ---
    status, res = stripe("GET", f"/v1/prices?product={product['id']}&active=true&limit=100")
    if status != 200:
        fail(f"Stripe prices list HTTP {status}: {json.dumps(res)[:200]}")
    price = None
    for pr in res.get("data", []):
        if (pr.get("currency") == "pln" and pr.get("unit_amount") == PRICE_GROSZE
                and pr.get("type") == "one_time" and not pr.get("recurring")):
            price = pr
            break
    if price is None:
        status, price = stripe("POST", "/v1/prices", {
            "product": product["id"],
            "currency": "pln",
            "unit_amount": PRICE_GROSZE,
            "tax_behavior": "inclusive",
        }, idem="core-pelna-rejestracja-price-1500")
        if status != 200:
            fail(f"Stripe price create HTTP {status}: {json.dumps(price)[:200]}")
    out["price"] = price["id"]
    out["amount"] = f"{PRICE_GROSZE / 100:.2f} PLN one_time"

    # --- Cloudflare: zmienna na Workerze core (PATCH settings) ---
    status, sdata = cf_deploy.call("GET", f"/accounts/{ACCOUNT}/workers/scripts/{SCRIPT}/settings")
    if status != 200:
        fail(f"CF settings GET HTTP {status}")
    settings = sdata.get("result") or {}
    bindings = list(settings.get("bindings") or [])
    existing = [b for b in bindings if b.get("name") == VAR_NAME]
    if existing and existing[0].get("text") == price["id"]:
        out["cf_var"] = "already_set"
    else:
        bindings = [b for b in bindings if b.get("name") != VAR_NAME]
        bindings.append({"name": VAR_NAME, "type": "plain_text", "text": price["id"]})
        # API settings wymaga multipart/form-data z polem "settings"
        # (JSON) — goły JSON zwraca 415 (sprawdzone na żywym API).
        boundary = "----cfsettings" + "0600"
        payload = json.dumps({"bindings": bindings}).encode()
        body = (
            f"--{boundary}\r\n".encode()
            + b'Content-Disposition: form-data; name="settings"\r\nContent-Type: application/json\r\n\r\n'
            + payload
            + f"\r\n--{boundary}--\r\n".encode()
        )
        status, res = cf_deploy.call(
            "PATCH", f"/accounts/{ACCOUNT}/workers/scripts/{SCRIPT}/settings",
            body, content_type=f"multipart/form-data; boundary={boundary}")
        if status != 200 or not res.get("success"):
            fail(f"CF settings PATCH HTTP {status}: {json.dumps(res.get('errors'))[:300]}")
        out["cf_var"] = "patched"
    # weryfikacja
    status, sdata = cf_deploy.call("GET", f"/accounts/{ACCOUNT}/workers/scripts/{SCRIPT}/settings")
    if status != 200:
        fail(f"CF settings verify GET HTTP {status}")
    names = {b.get("name"): b.get("text") for b in (sdata.get("result") or {}).get("bindings") or [] if b.get("type") == "plain_text"}
    out["cf_var_verified"] = names.get(VAR_NAME) == price["id"]
    out["app_version_on_worker"] = names.get("APP_VERSION")
    print(json.dumps(out, ensure_ascii=False, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main())
