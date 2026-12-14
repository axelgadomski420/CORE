# Runbook: KEYS — klucze, sekrety, rotacja (RADAR, Stage 9)

Zasady ogólne: sekrety żyją wyłącznie w `.env.production` na hoście
(nigdy w repo, nigdy w obrazie); brak klucza opcjonalnego = status
`unconfigured` i adapter nie jest wywoływany; każdy klucz dostawcy
dodajesz świadomie, po decyzji właściciela.

## Generowanie sekretów podstawowych

```bash
openssl rand -hex 32   # SESSION_SECRET
openssl rand -hex 32   # CSRF_SECRET (inna wartość niż SESSION_SECRET)
openssl rand -hex 32   # ENCRYPTION_KEY_HEX (32 bajty = 64 znaki hex)
openssl rand -hex 32   # POSTGRES_PASSWORD
```

Produkcyjny start odrzuca wartości placeholderowe z plików example
(`change-me…`, `CHANGE_ME…`, zerowy ENCRYPTION_KEY_HEX) — celowo.

## Web Push (VAPID)

```bash
npx web-push generate-vapid-keys
```

Jedna para na wdrożenie; te same `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY`
w env API **i** workera; `VAPID_SUBJECT` = `mailto:` lub `https:` URL
operatora. Rotacja VAPID unieważnia istniejące subskrypcje push
(użytkownicy włączą powiadomienia ponownie) — rób ją świadomie.

## Klucz Meta Model API (Muse)

1. Konto i klucz: panel dev.meta.ai (API keys) — klucz pokazuje się raz.
2. Wpisz jako `MODEL_API_KEY` (nazwa dostawcy) w `.env.production`.
3. **Sam klucz nie włącza płatnych wywołań.** Modele Muse są płatne:
   blokuje je budżet płatny = 0 (decyzja właściciela D5, osobna od klucza)
   oraz polityki per model z Etapu 6 (seed: brak zatwierdzonych).
   Włączenie = trzy świadome kroki: klucz → budżet > 0 → polityka modelu.
4. Warianty Contributor są zablokowane w kodzie (trenują na treści) —
   nie da się ich włączyć konfiguracją.

## Klucze providerów search / modeli

`OPENROUTER_API_KEY`, `OPENAI_API_KEY`, `TAVILY_API_KEY`,
`BRAVE_API_KEY`, `EXA_API_KEY`, `CEIDG_API_TOKEN` (darmowy token
z dane.gov.pl), `SEARXNG_BASE_URL` (własna instancja). Dodanie klucza
zmienia status adaptera na `configured` od następnego startu API;
statusy widać w logach startowych API i w UI (Źródła/Integracje).

## Rotacja — skutki uboczne (uczciwie)

| Sekret | Skutek rotacji |
|---|---|
| SESSION_SECRET | wszystkie sesje unieważnione (wylogowanie wszystkich) |
| CSRF_SECRET | aktywne formularze/sesje wymagają odświeżenia tokenu CSRF |
| ENCRYPTION_KEY_HEX | wartości zaszyfrowane starym kluczem (sekrety MFA, sekrety podpisów webhooków) stają się nieczytelne — użytkownicy ponownie włączą MFA, webhooki dostaną nowe sekrety. Planuj okno i komunikację. |
| POSTGRES_PASSWORD | zmień jednocześnie w postgres i w `.env.production` (DATABASE_URL usług) |
| VAPID | subskrypcje push do ponownego zapisania |
| Klucze API integracji (rdr_) | revoke w UI działa natychmiast; wydaj nowy klucz aplikacjom |

Po każdej rotacji: restart usług + `./infra/smoke.sh https://<domena>`.
