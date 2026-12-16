-- UI-UNIF (2026-12-16): preferencje motywu użytkownika dla Nakładki
-- Jednego UI (docs/UI_UNIFICATION.md §0 i §4). Motyw mieszka w profilu
-- CORE, nie w przeglądarce: jeden rekord na (organizacja, klucz
-- aplikacji = użytkownik powierzony temu kluczowi). prefs_json to
-- bieżące preferencje, previous_json to poprzednie — cel przycisku
-- Cofnij intencji core.theme.change. Zapis tylko przez
-- src/theme.ts (applyThemePrefs / revertThemePrefs), zawsze z audytem.
CREATE TABLE user_theme_prefs (
  organization_id TEXT NOT NULL,
  api_key_id TEXT NOT NULL,
  prefs_json TEXT NOT NULL,
  previous_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (organization_id, api_key_id)
);
