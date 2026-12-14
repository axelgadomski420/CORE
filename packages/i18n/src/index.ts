export type Locale = 'pl' | 'en';
export const SUPPORTED_LOCALES: readonly Locale[] = ['pl', 'en'];

/** Detect locale from a BCP-47 tag (system language by default, DESIGN_SYSTEM §8). */
export function detectLocale(tag: string | null | undefined): Locale {
  if (!tag) return 'pl';
  const primary = tag.toLowerCase().split('-')[0];
  return primary === 'en' ? 'en' : 'pl';
}

const pl = {
  'app.tagline': 'SEE EVERYTHING THAT MATTERS',
  'home.searchPlaceholder': 'Zapytaj, wklej link albo opisz misję badawczą…',
  'home.searchSubmit': 'Zapisz zapytanie',
  'home.searchNotice':
    'Zapytanie zostało zapisane. Wyszukiwanie wieloźródłowe rusza w Fazie 4 — to nie są jeszcze wyniki.',
  'home.createMission': 'Utwórz misję NEXUS (plan regułowy, Faza 3)',
  'home.modules': 'Moduły',
  'home.recentSearches': 'Ostatnie wyszukiwania',
  'home.recentMissions': 'Ostatnie misje',
  'home.serviceStatus': 'Status usług',
  'module.planned': 'Planowane — Faza {phase}',
  'module.available': 'Dostępne',
  'auth.login': 'Zaloguj się',
  'auth.register': 'Załóż konto',
  'auth.logout': 'Wyloguj',
  'auth.email': 'E-mail',
  'auth.password': 'Hasło',
  'auth.displayName': 'Nazwa wyświetlana',
  'auth.totp': 'Kod MFA (6 cyfr)',
  'auth.recovery': 'Kod odzyskiwania',
  'mission.cancel': 'Anuluj misję',
  'mission.status.draft': 'szkic (plan gotowy — zatwierdź i uruchom)',
  'mission.status.cancelled': 'anulowana',
  'common.loading': 'Ładowanie…',
  'common.error': 'Coś poszło nie tak',
  'common.empty': 'Brak danych',
  'common.offline': 'Jesteś offline. Dostępny jest tylko zapisany shell i dane lokalne; funkcje sieciowe nie działają offline.',
  'settings.security': 'Bezpieczeństwo: sesje i MFA',
  'settings.mfaEnable': 'Włącz MFA (TOTP)',
  'settings.mfaConfirm': 'Potwierdź kod z aplikacji',
} as const;

export type MessageKey = keyof typeof pl;

const en: Record<MessageKey, string> = {
  'app.tagline': 'SEE EVERYTHING THAT MATTERS',
  'home.searchPlaceholder': 'Ask, paste a link, or describe a research mission…',
  'home.searchSubmit': 'Save query',
  'home.searchNotice':
    'Query saved. Multi-source search launches in Phase 4 — these are not results yet.',
  'home.createMission': 'Create a NEXUS mission (rule-based plan, Phase 3)',
  'home.modules': 'Modules',
  'home.recentSearches': 'Recent searches',
  'home.recentMissions': 'Recent missions',
  'home.serviceStatus': 'Service status',
  'module.planned': 'Planned — Phase {phase}',
  'module.available': 'Available',
  'auth.login': 'Sign in',
  'auth.register': 'Create account',
  'auth.logout': 'Sign out',
  'auth.email': 'Email',
  'auth.password': 'Password',
  'auth.displayName': 'Display name',
  'auth.totp': 'MFA code (6 digits)',
  'auth.recovery': 'Recovery code',
  'mission.cancel': 'Cancel mission',
  'mission.status.draft': 'draft (plan ready — approve and start)',
  'mission.status.cancelled': 'cancelled',
  'common.loading': 'Loading…',
  'common.error': 'Something went wrong',
  'common.empty': 'No data',
  'common.offline': 'You are offline. Only the saved shell and local data are available; network features do not work offline.',
  'settings.security': 'Security: sessions and MFA',
  'settings.mfaEnable': 'Enable MFA (TOTP)',
  'settings.mfaConfirm': 'Confirm the code from your app',
};

export const messages: Record<Locale, Record<MessageKey, string>> = { pl, en };

export function t(locale: Locale, key: MessageKey, params?: Record<string, string | number>): string {
  let text: string = messages[locale][key] ?? messages.pl[key] ?? key;
  if (params) {
    for (const [k, v] of Object.entries(params)) text = text.replace(`{${k}}`, String(v));
  }
  return text;
}
