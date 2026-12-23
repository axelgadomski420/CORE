#!/usr/bin/env python3
"""setup_rejestracja_sub_stripe.py — konwersja PEŁNEJ rejestracji
konta AXUI z 15 zł jednorazowo na ABONAMENT 15 zł/mies.
(przyrost CORE 0.62.0, decyzja właściciela 2026-12-23 03:36).

JEDEN przebieg robi całą część Stripe naraz (zasada właściciela:
jedna paczka, zero kart):
  1. weryfikacja konta (musi być live Effdoa acct_1Sxoz7QymJpBfC1E);
  2. produkt prod_VrNUOoHuT6XKp3 (metadata app=core,
     kind=pelna_rejestracja) — opis aktualizowany na abonamentowy
     (stary opis mówił o aktywacji jednorazowej);
  3. cena RECURRING 15,00 zł PLN/mies. (interval=month,
     tax_behavior=inclusive — brutto, jak wszystkie ceny AXUI) —
     tworzona tylko, gdy brak zgodnej aktywnej (find-or-create,
     klucz idempotencji);
  4. stara cena jednorazowa price_1UpejbQymJpBfC1EVVYe76BZ zostaje
     NIETKNIĘTA (archiwalna; Stripe cen nie kasuje, a produkcyjny
     kod 0.60 wskazuje ją do czasu shipa 0.62);
  5. weryfikacja: pełna lista cen produktu + liczba subskrypcji
     na koncie (na produkcie rejestracji oczekiwane 0).

ŚWIADOMIE POZA TYM SKRYPTEM: podmiana bindingu Workera
STRIPE_PRICE_REJESTRACJA na nową cenę. Binding i kod zmieniają się
ATOMOWO w shipie 0.62 (ship_core_cf.py, EXTRA_PLAIN_BINDINGS) —
wskazanie produkcyjnego kodu 0.60 (mode=payment) na cenę
recurring ZATRZYMAŁOBY checkout rejestracji do dnia shipa.
Wypisuje wyłącznie identyfikatory i statusy — żadnych sekretów.
"""
import json
import sys
import urllib.error
import urllib.parse
import urllib.request

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request, read_json_response  # noqa: E402

STRIPE_CONN = "custom.stripe"
STRIPE_HOSTS = ["api.stripe.com"]
EXPECTED_ACCOUNT = "acct_1Sxoz7QymJpBfC1E"
PRODUCT_ID = "prod_VrNUOoHuT6XKp3"
OLD_PRICE_ID = "price_1UpejbQymJpBfC1EVVYe76BZ"
PRICE_GROSZE = 1500
NEW_DESCRIPTION = (
    "Pełna rejestracja konta AXUI — abonament 15 zł miesięcznie: "
    "adres imienazwisko@axui.pl, epicki profil i dostęp do aplikacji "
    "ekosystemu. Abonament odnawia się co miesiąc; po jego zakończeniu "
    "konto wraca do etapu darmowego (numer ID i dane zostają)."
)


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
    # --- 1. konto ---
    status, acct = stripe("GET", "/v1/account")
    if status != 200:
        fail(f"Stripe account HTTP {status}")
    if acct.get("id") != EXPECTED_ACCOUNT:
        fail(f"Nieoczekiwane konto Stripe: {acct.get('id')}")
    out["account"] = acct["id"]

    # --- 2. produkt + opis abonamentowy ---
    status, product = stripe("GET", f"/v1/products/{PRODUCT_ID}")
    if status != 200:
        fail(f"Stripe product HTTP {status}: {json.dumps(product)[:200]}")
    md = product.get("metadata") or {}
    if md.get("app") != "core" or md.get("kind") != "pelna_rejestracja":
        fail(f"Produkt {PRODUCT_ID} ma inne metadata: {md}")
    out["product"] = product["id"]
    if product.get("description") != NEW_DESCRIPTION:
        status, product = stripe("POST", f"/v1/products/{PRODUCT_ID}", {
            "description": NEW_DESCRIPTION,
        }, idem="core-pelna-rejestracja-product-desc-sub")
        if status != 200:
            fail(f"Stripe product update HTTP {status}: {json.dumps(product)[:200]}")
        out["product_description"] = "updated"
    else:
        out["product_description"] = "already_subscription_wording"

    # --- 3. cena recurring 15 zł/mies. (find-or-create) ---
    status, res = stripe("GET", f"/v1/prices?product={PRODUCT_ID}&active=true&limit=100")
    if status != 200:
        fail(f"Stripe prices list HTTP {status}: {json.dumps(res)[:200]}")
    prices = res.get("data", [])
    new_price = None
    old_price = None
    for pr in prices:
        rec = pr.get("recurring") or {}
        if (pr.get("currency") == "pln" and pr.get("unit_amount") == PRICE_GROSZE
                and pr.get("type") == "recurring" and rec.get("interval") == "month"):
            new_price = pr
        if pr.get("id") == OLD_PRICE_ID:
            old_price = pr
    created = False
    if new_price is None:
        status, new_price = stripe("POST", "/v1/prices", {
            "product": PRODUCT_ID,
            "currency": "pln",
            "unit_amount": PRICE_GROSZE,
            "tax_behavior": "inclusive",
            "nickname": "Pełna rejestracja AXUI — abonament 15 zł/mies.",
            "recurring": {"interval": "month"},
        }, idem="core-pelna-rejestracja-price-1500-monthly-v1")
        if status != 200:
            fail(f"Stripe price create HTTP {status}: {json.dumps(new_price)[:200]}")
        created = True
    out["new_price"] = new_price["id"]
    out["new_price_created_now"] = created
    out["new_price_terms"] = "15.00 PLN / month, recurring, tax_behavior=inclusive"
    out["old_price"] = OLD_PRICE_ID
    out["old_price_state"] = (
        f"active={old_price.get('active')}, type={old_price.get('type')} (nietknięta — archiwalna)"
        if old_price else "nie ma jej na liście aktywnych cen produktu"
    )

    # --- 4. subskrypcje na produkcie rejestracji (oczekiwane 0) ---
    status, subs = stripe("GET", "/v1/subscriptions?limit=100&status=all")
    if status != 200:
        fail(f"Stripe subscriptions HTTP {status}")
    on_product = 0
    for s in subs.get("data", []):
        for item in (s.get("items") or {}).get("data", []):
            price = item.get("price") or {}
            if price.get("product") == PRODUCT_ID:
                on_product += 1
                break
    out["subscriptions_on_product"] = on_product
    out["subscriptions_total_first_page"] = len(subs.get("data", []))

    out["worker_binding"] = (
        "STRIPE_PRICE_REJESTRACJA celowo NIE przestawiony w tym przebiegu — "
        "podmiana atomowo z kodem w shipie 0.62 (inaczej produkcyjny checkout "
        "0.60 w trybie payment dostałby cenę recurring i padł)."
    )
    print(json.dumps(out, ensure_ascii=False, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main())
