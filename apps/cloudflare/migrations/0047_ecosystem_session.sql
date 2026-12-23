-- CF-33 (FAZA 0 komfortowych przejść, projekt SSO-PRZEJSCIA):
-- rola konta ekosystemu + znacznik step-upu Panelu admina.
--
-- role: jawny atrybut konta ('user' | 'owner'). Konta ekosystemu
-- NIGDY nie dostają scope'u 'admin' w sensie klucza API — rola
-- owner to osobny atrybut, sprawdzany serwerowo (src/accounts.ts:
-- accountRole; rola wynika z kolumny ALBO z deklaracji ADMIN_EMAIL,
-- więc istniejące konto właściciela ma rolę od razu po migracji,
-- bez ręcznej operacji na bazie).
ALTER TABLE ecosystem_accounts ADD COLUMN role TEXT NOT NULL DEFAULT 'user';

-- admin_unlocked_at: kiedy właściciel potwierdził hasłem wejście
-- do Panelu admina W RAMACH TEJ sesji (step-up, projekt §3.6/§3.8).
-- NULL = panel zamknięty dla tej sesji. Kasowanie wiersza sesji
-- (wylogowanie) kasuje też odblokowanie — nie ma osobnego stanu.
ALTER TABLE ecosystem_sessions ADD COLUMN admin_unlocked_at TEXT;
