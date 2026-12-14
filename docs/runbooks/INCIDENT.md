# Runbook: INCIDENT (RADAR, Stage 9)

Kolejność przy podejrzeniu niekontrolowanego działania systemu:
**zatrzymaj → zabezpiecz dowody → diagnozuj**.

## 1. Kill switch (poziom organizacji)

W UI: Ustawienia → autonomia → kill switch, albo API (sesja właściciela
organizacji):

```
POST /v1/security/kill-switch
```

Kill switch blokuje wykonywanie misji przez silnik (autonomia organizacji)
— to pierwszy krok, gdy agenci robią coś nieoczekiwanego. Nie kasuje
danych i nie zatrzymuje samego workera.

## 2. Zatrzymanie workera (poziom procesu)

Gdy trzeba zatrzymać wykonywanie zadań natychmiast, niezależnie od
ustawień organizacji:

```bash
docker compose -f infra/docker-compose.prod.yml stop worker
# albo poza compose: SIGTERM do procesu workera (graceful: kończy bieżący
# przebieg pętli i zamyka pulę połączeń)
```

Misje w toku zostaną po wznowieniu odzyskane z leasingu jobs
(`recoverExpiredLeases` przy starcie workera) — zatrzymanie nie gubi
zadań, odkłada je.

## 3. Zatrzymanie całości

```bash
docker compose -f infra/docker-compose.prod.yml stop
```

Baza (wolumen `radar-pgdata`) zostaje nienaruszona.

## 4. Weryfikacja integralności audytu po incydencie

Po każdym incydencie bezpieczeństwa sprawdź łańcuch audytu (migracja
0010) jako zalogowany admin organizacji:

```
GET /v1/integrations/audit-chain/verify
```

Oczekiwane: `ok: true`, `head_matches: true`,
`unchained_after_chain_start: 0`. Wynik `ok: false` z `broken_at_seq`
wskazuje dokładny wpis, od którego łańcuch się nie zgadza — zabezpiecz
dump bazy przed dalszymi zapisami (krok 3 + backup) i eskaluj do
właściciela. Wpisy sprzed migracji 0010 raportowane są jako
`legacy_entries` — to stan historyczny, nie ślad manipulacji.

## 5. Rotacja po incydencie

Jeśli incydent mógł ujawnić sekrety: [KEYS.md](KEYS.md) — rotacja
SESSION_SECRET/CSRF_SECRET (unieważnia wszystkie sesje),
ENCRYPTION_KEY_HEX (uwaga na dane zaszyfrowane starym kluczem) i kluczy
API integracji (revoke w UI Integracje działa natychmiast).

## 6. Komunikacja

Fakty, nie domysły: co wykryto, kiedy, jaki zakres danych, jakie kroki
podjęto. Decyzje prawne (np. notyfikacja RODO) należą do właściciela.
