-- 0053: licznik zużycia API per dostawca + model (przyrost
-- 0.71.0-panel-admin, polecenie właściciela 2026-12-30 09:05:
-- „Chciałbym widzieć ile api zużywam i czego").
--
-- provider_quota_windows (0033) liczy dostawcę jako całość i NIE
-- rozróżnia błędów ani modeli — ten licznik jest ewidencją
-- strażnika i zostaje nietknięty. Nowa tabela jest OSOBNYM,
-- addytywnym licznikiem zapisywanym w tym samym miejscu bramki
-- wyjściowej (src/egress.ts callChatCompletion, obok
-- recordFreeQuotaUsage): per dostawca + model + dzień UTC —
-- wywołania, tokeny wejścia/wyjścia (gdy dostawca zwraca usage),
-- błędy HTTP/sieciowe oraz osobno odmowy 429 dostawcy z czasem
-- ostatniego wystąpienia. Panel admina (GET /v1/admin/api-usage)
-- pokazuje modele OD TEJ MIGRACJI — wcześniejszy okres uczciwie
-- raportuje jako „brak danych per model", niczego nie wstecznie
-- nie wymyśla.
CREATE TABLE IF NOT EXISTS provider_model_usage_daily (
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  day TEXT NOT NULL,
  calls INTEGER NOT NULL DEFAULT 0,
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  errors INTEGER NOT NULL DEFAULT 0,
  rate_limited INTEGER NOT NULL DEFAULT 0,
  last_rate_limited_at TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (provider, model, day)
);
