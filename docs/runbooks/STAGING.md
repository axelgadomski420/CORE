# Runbook: STAGING — co zakłada właściciel (RADAR, Stage 9)

Ten dokument jest listą kroków po stronie WŁAŚCICIELA. Kod jest gotowy
(patrz docs/FINAL_READINESS.md); poniższe konta i decyzje są poza kodem
i nie da się ich zastąpić żadnym skryptem.

## Zweryfikowane limity (2026-12-14, RADAR_INFRASTRUCTURE.md §2)

- **Oracle Always Free A1: 2 OCPU i 12 GB RAM łącznie** (po zmianie
  z czerwca 2026), 200 GB storage, 10 TB egress/mies. Ryzyka: capacity
  przy tworzeniu instancji i reclamation instancji idle — backup poza
  Oracle (krok 5) jest obowiązkowy, nie opcjonalny.
- **Cloudflare Free:** Workers 100 000 req/dzień i **10 ms CPU** —
  Workers służą RADAR wyłącznie jako edge (DNS, TLS, cache PWA,
  rate-limit). Cały monolit działa na Oracle; nie planuj niczego
  obliczeniowego w Workers Free.

## Krok 1 — Oracle Cloud (origin)

1. Załóż konto Oracle Cloud; home region wybierz w UE (np. Frankfurt)
   — home region określa, gdzie mogą powstać zasoby Always Free (D3/D11).
2. Utwórz instancję A1 (Ampere) w limicie 2 OCPU / 12 GB RAM, dysk
   w ramach 200 GB. Przy błędzie capacity: ponawiaj w innym AD albo
   rozważ plan B (płatny VPS w UE — koszt do weryfikacji przed zakupem).
3. Zainstaluj Docker + Docker Compose v2; otwórz wyłącznie: SSH (klucz,
   najlepiej z ograniczeniem IP) oraz port weba (docelowo tylko dla
   zakresów Cloudflare).
4. Sklonuj repo, przygotuj `.env.production` — [DEPLOY.md](DEPLOY.md).

## Krok 2 — Cloudflare (edge)

1. Załóż konto Cloudflare i dodaj domenę (D2: wybór nazwy należy do
   właściciela; koszt domeny do weryfikacji u rejestratora).
2. Rekord DNS (proxied) → adres instancji Oracle; SSL/TLS: tryb
   Full (Strict) z certyfikatem origin.
3. To wszystko na start: cache statycznego PWA i ochrona wejścia.
   Workers/Queues/Workflows NIE są częścią wdrożenia RADAR.

## Krok 3 — Pierwszy deploy

Według [DEPLOY.md](DEPLOY.md): check-deploy → backup (pusty start:
pomiń) → build → migracje → up → smoke. Smoke musi przejść na domenie,
nie tylko na localhost.

## Krok 4 — Klucze (opcjonalnie, każdy osobno)

Według [KEYS.md](KEYS.md). Minimalne wdrożenie działa bez żadnego
klucza dostawcy: rejestry bezkluczowe (KRS, Biała Lista, ELI, BZP),
RSS i web-fetch działają od razu; reszta uczciwie raportuje
`unconfigured`.

## Krok 5 — Backup poza hostem

Zautomatyzuj `infra/backup.sh` (cron na hoście, retencja 14) i kopiuj
dumpy poza Oracle (np. Cloudflare R2 — 10 GB-month w Free; albo inna
lokalizacja właściciela). Backup istniejący tylko na tym samym hoście
nie chroni przed utratą konta/instancji. Przetestuj restore na świeżej
bazie przynajmniej raz po wdrożeniu (procedura jak
`infra/test-backup-restore.sh`, tylko na prawdziwych danych staging).

## Decyzje, które muszą paść przed produkcją (nie stagingiem)

D1 (repo public/private + `ci.yml` przez git), D5 (budżet płatny AI),
D10 (cennik — brak decyzji, kod go nie wymyśla), D11 (DPA z dostawcami).
Pełna bramka: docs/FINAL_READINESS.md.
