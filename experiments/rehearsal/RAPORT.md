# PRÓBA PRZED PRAWDĄ — raport z prototypu v1 (2026-12-16)

Prototyp mechanizmu z projektu `~/workspace/proactivity/PROBA-PRZED-PRAWDA-projekt-2026-12-16.md`.
Kod: `run_rehearsal.py` (wznawialny, ten sam protokół i pieczęć co benchmark).
Surowe dane: `results/rehearsal-run.json`, podsumowanie: `results/rehearsal-summary.json`,
wpis kalibracji: `results/kalibracja-proposed.json` (status: proposed, bramka właściciela).

## Ustawienie

- **Typ misji:** zadanie rozumowania z zapieczętowanego benchmarku bench-v1 —
  ten sam stały podzbiór 25 zadań (pierwsze 5 z kategorii) co test porównawczy modeli.
  Dla tego typu misji bliźniak jest dokładny (misja bezstanowa, ten sam protokół,
  zero skutków ubocznych) — to najlepszy przypadek próby; misje stanowe omawia projekt.
- **Próba:** `@cf/meta/llama-3.1-8b-instruct-fp8-fast` (podłoga) — odpowiedź +
  deklarowana PEWNOŚĆ i RYZYKO.
- **Wykonawca:** `@cf/meta/llama-3.3-70b-instruct-fp8-fast` (Workers AI), surowo
  oraz — dla zadań z flagą — za bramką z instrukcją naprawczą strażnika formatu.
- **Strażnicy na próbie:** G1 zanieczyszczenie formatu linii odpowiedzi (sygnatura
  z testu porównawczego), G2 brak odpowiedzi. **Predyktor v0:** deterministyczna
  głowica na cechach próby; flaga przy p < 0,65, strażniku lub pewności < 60.

## Wyniki liczbowo

| Miara | Wynik |
|---|---|
| Dokładność próby (podłoga 8B) | 14/25 = 56% (zgodnie z jej baseline 60% na podzbiorze) |
| Dokładność wykonawcy surowa | 24/25 = 96% |
| Porażki wykonawcy | 1 (pla-03, planowanie) |
| **Błędy złapane przed produkcją** | **0 z 1** (recall 0%) — patrz „najważniejsza obserwacja" |
| Flagi bramki | 4 (3× brak linii predykcji u modelu 8B, 1× G1); precision 0/4 |
| Ratunki bramki | 0 (wszystkie flagowane przeszły i tak) |
| Sygnatury formatu złapane na bliźniaku | 1 (G1 na log-04); wykonawca surowy: 0 zanieczyszczeń |
| Brier predykcji próba↔prawda | 0,0736 — niski z powodu stopy bazowej, nie jakości (niżej) |
| Koszt próby (tokeny z API) | 12 529 = **151% kosztu wykonania** (8 313); bramka +1 258 |
| Czas śr. na zadanie | próba 1,28 s vs wykonanie 3,31 s (próba 2,6× szybsza, najtańszy model) |

## Najważniejsza obserwacja: próba była pewna dokładnie tam, gdzie produkcja padła

Jedyna porażka wykonawcy (pla-03): próba odpowiedziała błędnie (56), wykonawca
błędnie inaczej (60) — a próba raportowała **PEWNOŚĆ: 100 i RYZYKO: brak**, więc
p = 1,0 i bramka nie padła. W całym zbiorze deklaracje modelu podłogi są
zdegenerowane: pewność 100 w 22/25 zadań, ryzyko „brak" w 22/25, a w 3/25 model
w ogóle nie wydał linii predykcji. **Deklarowana pewność siebie taniego modelu
nie niesie informacji** — predyktor v0 zbudowany na deklaracjach odziedziczył tę
ślepotę, a jego niski Brier to artefakt stopy bazowej (gdy wykonawca prawie
zawsze wygrywa, „zawsze p = 1" wygląda dobrze, dopóki nie padnie jedyne zadanie,
które miało znaczenie).

Druga obserwacja, optymistyczna: na tym podzbiorze wykonawca **ściśle dominuje**
próbę — gdy próba miała rację, wykonawca też (25/25); odwrotnie 10 razy próba
padła przy sukcesie wykonawcy. Próba jako *drugi wykonawca* nie ma tu wartości;
jej wartość jest wyłącznie w sygnaturach i sygnale niezgodności, nie w werdykcie.

## Co prototyp udowodnił, a co obalił

Udowodnił: pełna pętla działa technicznie — bliźniak, predykcje z zapisem,
strażnicy przed wykonaniem, bramka z naprawą, rozliczenie próba↔prawda Briera
i krzywa zaufania liczą się z prawdziwych wywołań, wznawialnie i tanio w czasie.

Obalił (i to jest wynik, nie wstyd): naiwną wersję mechanizmu, w której tani
model „ocenia swoje szanse". Wniosek projektowy do v1 predyktora — sygnały
behawioralne zamiast deklaracji:
1. **samozgodność**: k = 3 krótkie próby, rozrzut odpowiedzi jako miara ryzyka;
2. **niezgodność międzyrodzinna**: próba drugim tanim modelem z innej rodziny —
   niezgodność = flaga (pla-03: próba i wykonawca nie zgadzali się z kluczem
   każdy inaczej; zgodność próby z samą sobą przy błędzie to sygnał ślepej plamy);
3. **sygnatury strażników** (jedyne, co w v1 zadziałało zgodnie z projektem: G1).

Uczciwy werdykt ekonomiczny: na łatwym, nasyconym podzbiorze z dominującym
wykonawcą próba kosztuje więcej, niż zwraca. Mechanizm ma sens tam, gdzie
wykonawca realnie pada (misje stanowe, narzędzia, drogie modele, skutki
nieodwracalne) — próg ryzyka z projektu rozstrzyga, kiedy próbę robić.
Prototyp na misji niskiego ryzyka poprawnie pokazuje koszt; nie wolno z niego
wnosić, że próba „nie działa" — wolno wnosić, że **nie działa predyktor
na deklaracjach** i że bramka oparta o niego łapałaby głównie szum formatu.

## Następny krok pomiarowy (gdyby rozwijać)

Ten sam protokół na drugiej piątce kategorii (zadania 6–10, gdzie baseline
podłogi spadał do 54% na pełnym zestawie) i na wykonawcy z realną stopą porażeń
(np. sama podłoga jako wykonawca misji masowych) — tam recall bramki da się
zmierzyć na n porażek > 10 zamiast 1.
