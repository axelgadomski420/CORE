import { describe, expect, it } from 'vitest';
import { contrastRatio } from './contrast.js';

/**
 * DESIGN_SYSTEM §1/§6: every text/background pair >= 4.5:1 (WCAG 2.2 AA)
 * in both themes. Values mirror src/tokens.css.
 */
const LIGHT = {
  bg: '#f4f4f6', surface: '#ffffff', mutedBg: '#e9e9ee',
  text: '#17171c', muted: '#4c4c55', accent: '#5b21b6', onAccent: '#ffffff',
  success: '#0c6b34', warning: '#8a5a00', danger: '#b3261e',
};
const DARK = {
  bg: '#0a0a0e', surface: '#15151c', mutedBg: '#1e1e28',
  text: '#f2f2f5', muted: '#b9b9c4', accent: '#c4b5fd', onAccent: '#1d1038',
  success: '#4ade80', warning: '#fbbf24', danger: '#f87171',
};

describe.each([
  ['Pearl (light)', LIGHT],
  ['Obsidian (dark)', DARK],
])('contrast AA — %s', (_name, theme) => {
  it('body text on bg/surface/muted surface', () => {
    expect(contrastRatio(theme.text, theme.bg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(theme.text, theme.surface)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(theme.text, theme.mutedBg)).toBeGreaterThanOrEqual(4.5);
  });
  it('muted text on bg/surface', () => {
    expect(contrastRatio(theme.muted, theme.bg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(theme.muted, theme.surface)).toBeGreaterThanOrEqual(4.5);
  });
  it('accent as text on surface, on-accent on accent fill', () => {
    expect(contrastRatio(theme.accent, theme.surface)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(theme.onAccent, theme.accent)).toBeGreaterThanOrEqual(4.5);
  });
  it('status colors as text on surface', () => {
    expect(contrastRatio(theme.success, theme.surface)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(theme.warning, theme.surface)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(theme.danger, theme.surface)).toBeGreaterThanOrEqual(4.5);
  });
});
