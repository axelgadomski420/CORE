import { describe, expect, it } from 'vitest';
import { detectLocale, messages, t } from './index.js';

describe('i18n', () => {
  it('detects system language with PL fallback', () => {
    expect(detectLocale('en-US')).toBe('en');
    expect(detectLocale('pl-PL')).toBe('pl');
    expect(detectLocale('de-DE')).toBe('pl');
    expect(detectLocale(null)).toBe('pl');
  });
  it('every PL key exists in EN', () => {
    for (const key of Object.keys(messages.pl)) {
      expect(messages.en[key as keyof typeof messages.en], key).toBeTruthy();
    }
  });
  it('interpolates params', () => {
    expect(t('en', 'module.planned', { phase: 4 })).toContain('Phase 4');
    expect(t('pl', 'module.planned', { phase: 6 })).toContain('Faza 6');
  });
});
