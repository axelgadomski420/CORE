/**
 * LUMEN X — identity registry, CORE-side mirror (CF-22).
 *
 * The CANONICAL registry lives in the SALDO repository
 * (~/workspace/saldo/src/domain/identity.ts, IDENTITY_REGISTRY) —
 * it is the single source of truth for the whole ecosystem, per
 * docs/UI_SYSTEM.md §9. This module mirrors its values for the
 * Cloudflare edition of CORE (which has no build-time link to the
 * SALDO repo); the worker test suite asserts the CORE projection
 * (public/style.css tokens, public/icon.svg) against the values
 * below, and this file is updated in the same change as the
 * canonical registry whenever an identity changes.
 *
 * CF-22 reconciliation decision (2026-12-15, recorded in
 * docs/UI_SYSTEM.md §10): THE REGISTRY WINS. The live CORE/HALO
 * builds ran on a shared sea teal (#39d0c4) that (a) was never in
 * the registry and (b) sits inside the SALDO_JDG family (electric
 * teal #0a6e61/#4fd8c8), so CORE and a JDG panel could be confused
 * at a glance — exactly what LUMEN X forbids. CORE therefore ships
 * its registered cosmic indigo (#3d348b / #a5a0ff) from CF-22 on,
 * and HALO received its own registered identity (rose halo,
 * #c2185b / #ff9eb5, icon ◠) instead of borrowing CORE's colour.
 * One decision for the whole ecosystem — SALDO and HALO adopt the
 * same registry state; no per-app improvisation.
 *
 * WCAG 2.2 AA contract (same as the canonical registry): every
 * accentLight reaches ≥ 4.5:1 as text on #f6f7f9 and #ffffff;
 * every accentDark reaches ≥ 4.5:1 on #0a0c10 and #000000. Colour
 * is never the only signal: label + icon travel with the accent.
 */

export type IdentityId =
  | 'SALDO_PRIVATE'
  | 'SALDO_JDG'
  | 'SALDO_COMPANY'
  | 'SALDO_FOUNDATION'
  | 'CORE'
  | 'HALO'
  | 'LUMLIST'
  | 'RADAR'
  | 'MUSE';

export interface AppIdentity {
  readonly id: IdentityId;
  readonly status: 'active' | 'reserve';
  readonly namePl: string;
  readonly nameEn: string;
  readonly familyPl: string;
  readonly familyEn: string;
  readonly icon: string;
  readonly accentLight: string;
  readonly accentDark: string;
  readonly softLight: string;
  readonly softDark: string;
}

export const IDENTITY_REGISTRY: Readonly<Record<IdentityId, AppIdentity>> = {
  SALDO_PRIVATE: {
    id: 'SALDO_PRIVATE', status: 'active',
    namePl: 'SALDO — osoba prywatna', nameEn: 'SALDO — private individual',
    familyPl: 'Szafir i lód', familyEn: 'Sapphire & ice', icon: '●',
    accentLight: '#0b4fa8', accentDark: '#93d4ff',
    softLight: 'rgba(11, 79, 168, 0.1)', softDark: 'rgba(147, 212, 255, 0.14)',
  },
  SALDO_JDG: {
    id: 'SALDO_JDG', status: 'active',
    namePl: 'SALDO — jednoosobowa działalność', nameEn: 'SALDO — sole trader',
    familyPl: 'Elektryczny turkus', familyEn: 'Electric teal', icon: '▲',
    accentLight: '#0a6e61', accentDark: '#4fd8c8',
    softLight: 'rgba(10, 110, 97, 0.1)', softDark: 'rgba(79, 216, 200, 0.12)',
  },
  SALDO_COMPANY: {
    id: 'SALDO_COMPANY', status: 'active',
    namePl: 'SALDO — spółka', nameEn: 'SALDO — company',
    familyPl: 'Głęboki fiolet i ultrafiolet', familyEn: 'Deep violet & ultraviolet', icon: '■',
    accentLight: '#5e2b97', accentDark: '#c9a7ff',
    softLight: 'rgba(94, 43, 151, 0.1)', softDark: 'rgba(201, 167, 255, 0.14)',
  },
  SALDO_FOUNDATION: {
    id: 'SALDO_FOUNDATION', status: 'active',
    namePl: 'SALDO — fundacja', nameEn: 'SALDO — foundation',
    familyPl: 'Szmaragd i nefryt', familyEn: 'Emerald & jade', icon: '◆',
    accentLight: '#0a6e4f', accentDark: '#3fe0a8',
    softLight: 'rgba(10, 110, 79, 0.1)', softDark: 'rgba(63, 224, 168, 0.12)',
  },
  CORE: {
    id: 'CORE', status: 'active',
    namePl: 'CORE — mózg ekosystemu', nameEn: 'CORE — ecosystem brain',
    familyPl: 'Kosmiczne indygo', familyEn: 'Cosmic indigo', icon: '◉',
    accentLight: '#3d348b', accentDark: '#a5a0ff',
    softLight: 'rgba(61, 52, 139, 0.1)', softDark: 'rgba(165, 160, 255, 0.14)',
  },
  HALO: {
    id: 'HALO', status: 'active',
    namePl: 'HALO — sekretarka głosowa', nameEn: 'HALO — voice secretary',
    familyPl: 'Różana aureola', familyEn: 'Rose halo', icon: '◠',
    accentLight: '#c2185b', accentDark: '#ff9eb5',
    softLight: 'rgba(194, 24, 91, 0.1)', softDark: 'rgba(255, 158, 181, 0.14)',
  },
  LUMLIST: {
    id: 'LUMLIST', status: 'active',
    namePl: 'LUMLIST — przeglądarka i poczta', nameEn: 'LUMLIST — browser and mail',
    familyPl: 'Światło', familyEn: 'Light', icon: '☼',
    accentLight: '#856800', accentDark: '#ffd166',
    softLight: 'rgba(133, 104, 0, 0.1)', softDark: 'rgba(255, 209, 102, 0.14)',
  },
  RADAR: {
    id: 'RADAR', status: 'reserve',
    namePl: 'RADAR (tożsamość rezerwowa)', nameEn: 'RADAR (reserve identity)',
    familyPl: 'Bursztyn i pomarańcz sygnałowa', familyEn: 'Amber & signal orange', icon: '◎',
    accentLight: '#9a4a00', accentDark: '#ffab4a',
    softLight: 'rgba(154, 74, 0, 0.1)', softDark: 'rgba(255, 171, 74, 0.14)',
  },
  MUSE: {
    id: 'MUSE', status: 'reserve',
    namePl: 'MUSE (tożsamość rezerwowa)', nameEn: 'MUSE (reserve identity)',
    familyPl: 'Magenta', familyEn: 'Magenta', icon: '✦',
    accentLight: '#a1126e', accentDark: '#ff7ad9',
    softLight: 'rgba(161, 18, 110, 0.1)', softDark: 'rgba(255, 122, 217, 0.14)',
  },
};

/** Semantic colours are fixed forever and never reused as an
 * identity colour (canonical registry, mirrored for the tests). */
export const SEMANTIC_COLORS = {
  success: { light: '#177245', dark: '#4ade80', contrast: '#0d5c36' },
  warning: { light: '#9a6700', dark: '#ffb454', contrast: '#8a5a00' },
  danger: { light: '#b42318', dark: '#ff9d94', contrast: '#7a1a12' },
  info: { light: '#175cd3', dark: '#84adff', contrast: '#175cd3' },
  focus: { light: '#175cd3', dark: '#84adff', contrast: '#175cd3' },
} as const;

export function identityTheme(id: IdentityId): AppIdentity {
  const identity = IDENTITY_REGISTRY[id];
  if (!identity) throw new Error(`unknown identity: ${id}`);
  return identity;
}
