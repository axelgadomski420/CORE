# UJEDNOLICENIE UI EKOSYSTEMU — PROGRESS (Master Prompt v2)

Zadanie: jedno ujednolicenie UI dla SALDO/CORE/HALO/LUMLIST. Wykonawca: jeden agent (bez paneli). Start: 2026-12-16 01:28 CET.

- [x] Krok 1a (01:28–01:36): przeczytany czat CORE (decyzje 23:22–00:53) + UI_SYSTEM.md + rejestr SALDO identity.ts + PROGRESS LUMLIST. Ustalenia krytyczne: rejestr NIE ma LUMLIST; LUMLIST przebieg 3 użył indygo CORE #3d348b wbrew decyzji (złoto #ffd166).
- [ ] Krok 1b: docs/UI_UNIFICATION.md (CORE + kopia proactivity) — decyzje finalne ze źródłami + odrzucone kierunki.
- [ ] Krok 2: pakiet tokenów + mechanizm motywu czatem w CORE (identity mirror +LUMLIST, theme.ts, migracja preferencji, intencja theme.change, PWA: zmienne + przełączniki dostępności/tryb ruchu).
- [ ] Krok 3a: CORE deploy (ship, tylko delta) + weryfikacja na żywo.
- [ ] Krok 3b: LUMLIST — warstwa wizualna na złoto LUMLIST (nie indygo), testy.
- [ ] Krok 3c: SALDO — wpis LUMLIST w rejestrze + test tożsamości lokalnie (bez deployu).
- [ ] Krok 3d: HALO — tokeny rejestru + okienko czatu w jej zakresie.
- [ ] Krok 4: raport końcowy + oszacowanie kosztu.

**Następny krok:** UI_UNIFICATION.md.
**Stan wznowienia:** decyzje D1–D8 zebrane w czacie zadania; rejestr SALDO bez LUMLIST; CORE src ma intent.ts (CF-25), identity.ts (lustro CF-22), migracje do 0029.

## Stan 2026-12-16 ~02:1x (po korektach właściciela 01:30)
- Krok 2 ZROBIONY: theme.ts (silnik tokenów + kontrakt nakładki), migracja 0030, intencja core.theme.change z podpytaniem, GET/PUT /v1/theme, PWA (karta motywu + loadTheme + zdania-opcje), SW core-shell-v21-uiunif, APP_VERSION 0.28.0-uiunif-nakladka. Testy CORE 270/270 (theme 7/7).
- Krok 3b LUMLIST ZROBIONY: LUMLIST_REGISTRY + most themeProfileFromCoreProfile (+bliźniak w app.ts); testy 63/63, typecheck czysty. Bez deployu (wątek LUMLIST).
- Krok 3c SALDO ZROBIONY lokalnie: wpis LUMLIST w rejestrze + test 9 tożsamości; 25/25. Bez deployu.
- Krok 3d HALO ZROBIONY lokalnie: znaleziony dryf PRODUKCYJNY (turkus #39d0c4 zamiast różu rejestru) — zamiana rodziny akcentu w style.css + icon.svg, embedded przeregenerowane, testy 111/111. Deploy HALO poza przyrostem.
- Delegacja CORE: zadanie Brain a83ae1ce done formalnie, findings = 2x step_error, producer_model null — analizy NIE wykonał; liczby policzył wykonawca; feedback 5624752a zapisany.
- Krok 3a W TOKU: ship_core (deploy-only) — 1. próba padła na limicie pusha (3159 plików > 2000; push pójdzie ręcznie deltą ~15 plików), 2. próba padła na kolizji chunków konektora, 3. próba w tle.
- Następny krok: po wyniku shipa — weryfikacja na żywo (status 0.28, GET /v1/theme, intencja motywu) + ręczny push delty na GitHub + raport końcowy (krok 4).
- Stan wznowienia: jeśli ship w tle padnie, ponowić `python3 scripts/ship_core.py --message-file /tmp/ship-msg-uiunif.txt --skip-tests --skip-push` z ~/workspace/core/apps/cloudflare; potem push delty plików: docs/UI_UNIFICATION.md, PROGRESS-UI-UNIF.md, apps/cloudflare/{src/identity.ts, src/theme.ts, src/intent.ts, src/index.ts, src/public-assets.ts, migrations/0030_theme_prefs.sql, public/index.html, public/app.js, public/style.css, public/sw.js, test/theme.test.ts, test/worker.test.ts, wrangler.toml}.
