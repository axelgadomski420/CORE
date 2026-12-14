-- RADAR Cloudflare edition (CF-1) — whole-network integration registry.
-- Every row below was verified from the RADAR VM on 2026-12-14 with a
-- live request (evidence summarized in limits_note and in
-- docs/RADAR_AUTONOMY_AUDIT.md, CF-1 section). Statuses:
--  * 'connected' + watch_type  -> adapter implemented in this slice AND
--    the API answered a live request;
--  * 'connected' + no watch_type -> API live-verified, registry entry
--    only (no watch adapter in CF-1 yet) — the note says so;
--  * 'unstable' / 'unconfigured' -> named, with the reason.

INSERT INTO sources (id, name, category, docs_url, auth_method, status, limits_note, watch_type) VALUES
  ('gdelt', 'GDELT 2.0 DOC API', 'news', 'https://blog.gdeltproject.org/gdelt-2-0-our-global-world-in-realtime/', 'none', 'unstable',
   'Free, keyless, documented. Live tests 2026-12-14 (two independent series): mostly HTTP 429 ("limit requests to one every 5 seconds") even when the 5 s spacing was respected on this shared egress IP; one 200 with articles observed. Treat as an opportunistic source with backoff, never a guaranteed one. Watch adapter implemented.', 'gdelt'),
  ('nbp', 'NBP Web API (exchange rates)', 'finance', 'https://api.nbp.pl/', 'none', 'connected',
   'Free, keyless official NBP API. Live-verified 2026-12-14 (table A, HTTP 200). New adapter written for this slice from the official docs (no code copied from SALDO).', 'nbp'),
  ('hackernews', 'Hacker News (Algolia + Firebase)', 'news', 'https://hn.algolia.com/api', 'none', 'connected',
   'Free, keyless. Both APIs live-verified 2026-12-14 (HTTP 200). Watch uses the Algolia front-page search (1 request per check); Firebase API also available.', 'hackernews'),
  ('wikidata', 'Wikidata API', 'knowledge', 'https://www.wikidata.org/w/api.php', 'none', 'connected',
   'Free, keyless (action API, wbsearchentities). Live-verified 2026-12-14 (HTTP 200, Q270 Warsaw). Registry entry only in CF-1 — no watch adapter yet.', NULL),
  ('wikipedia', 'Wikipedia API', 'knowledge', 'https://www.mediawiki.org/wiki/API:Main_page', 'none', 'connected',
   'Free, keyless MediaWiki action API. Live-verified 2026-12-14 (HTTP 200 search). Registry entry only in CF-1 — no watch adapter yet.', NULL),
  ('common-crawl', 'Common Crawl Index (CDX)', 'web', 'https://index.commoncrawl.org/', 'none', 'unstable',
   'Free, keyless. Live tests 2026-12-14: collinfo.json reliably HTTP 200 (latest collection CC-MAIN-2026-47), but CDX queries were intermittent — 1 success in 4 attempts across two test series, otherwise 504 Gateway Time-out / no answer within 15 s. Any future adapter needs retry and a timeout above 15 s. Registry entry only in CF-1.', NULL),
  ('github', 'GitHub Public REST API', 'code', 'https://docs.github.com/en/rest', 'none', 'connected',
   'Keyless = 60 requests/hour per IP (live-verified 2026-12-14 via /rate_limit: core limit 60). A token raises this to 5000/h but no token is configured. Registry entry only in CF-1.', NULL),
  ('sejm', 'Sejm API (proceedings)', 'government', 'https://api.sejm.gov.pl/', 'none', 'connected',
   'Free, keyless. Live-verified 2026-12-14: GET /sejm/term HTTP 200. Distinct from ELI (/eli). Registry entry only in CF-1. No public Senat API was verified (api.senat.gov.pl did not answer) — no Senat row is seeded.', NULL),
  ('dane-gov-pl', 'dane.gov.pl API', 'government', 'https://api.dane.gov.pl/', 'none', 'connected',
   'Free, keyless CKAN-style catalog API (v1.4). Live-verified 2026-12-14 (HTTP 200 dataset list). Registry entry only in CF-1.', NULL),
  ('open-meteo', 'Open-Meteo', 'weather', 'https://open-meteo.com/', 'none', 'connected',
   'Free, keyless weather API (non-commercial free tier per provider terms). Live-verified 2026-12-14 (HTTP 200 forecast for Warsaw). Context source; registry entry only in CF-1.', NULL),
  ('eur-lex-cellar', 'EUR-Lex CELLAR SPARQL', 'government', 'https://publications.europa.eu/webapi/rdf/sparql', 'none', 'connected',
   'Free, keyless SPARQL endpoint of the EU Publications Office. Live-verified 2026-12-14 (HTTP 200, trivial SELECT answered). Gotcha: the result format must be negotiated with the Accept header — a format= parameter returns 406. Practical query timeout ~60 s; heavy queries are slow. Registry entry only in CF-1.', NULL),
  ('rsshub', 'RSSHub (public instance rsshub.app)', 'news', 'https://docs.rsshub.app/', 'none', 'unstable',
   'Public instance answered HTTP 403 with a Cloudflare challenge from this VM on 2026-12-14. Public instances are best-effort and frequently rate-limited/challenged; a self-hosted instance is not possible on Workers. No adapter in CF-1.', NULL),
  ('cloudflare-radar', 'Cloudflare Radar API', 'internet', 'https://developers.cloudflare.com/radar/', 'token', 'unconfigured',
   'Requires a Cloudflare API token with Account -> Radar -> Read (account does not exist yet); unauthenticated calls return error 9106. Radar data is licensed CC BY-NC 4.0 — a licensing constraint for a commercial RADAR, owner decision. Status unconfigured by design.', NULL);
