import { describe, expect, it, vi } from 'vitest';
import { isIOS, needsHomeScreenInstall, pushBlockedByIosInstall, type PlatformEnv } from './platform.js';
import { initialSwUpdateState, shouldShowUpdateBanner, swUpdateReducer, urlBase64ToUint8Array } from './pwa.js';
import { enqueue, flushQueue, readQueue, readSyncStatus } from './offlineQueue.js';

const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const ANDROID_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';

function env(userAgent: string, standalone: boolean): PlatformEnv {
  return { userAgent, standalone, maxTouchPoints: 5 };
}

describe('platform detection (Stage 7)', () => {
  it('iOS Safari tab: install hint shown, push blocked until installed', () => {
    const e = env(IPHONE_UA, false);
    expect(isIOS(e)).toBe(true);
    expect(needsHomeScreenInstall(e)).toBe(true);
    expect(pushBlockedByIosInstall(e)).toBe(true);
  });
  it('iOS standalone web app: no install hint, push not blocked by install', () => {
    const e = env(IPHONE_UA, true);
    expect(needsHomeScreenInstall(e)).toBe(false);
    expect(pushBlockedByIosInstall(e)).toBe(false);
  });
  it('Android Chrome: not iOS, no home-screen instruction', () => {
    const e = env(ANDROID_UA, false);
    expect(isIOS(e)).toBe(false);
    expect(needsHomeScreenInstall(e)).toBe(false);
  });
  it('iPadOS desktop UA with touch is detected as iOS', () => {
    const e = { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15', standalone: false, maxTouchPoints: 5 };
    expect(isIOS(e)).toBe(true);
  });
});

describe('service worker update logic (Stage 7)', () => {
  it('banner shows only after need-refresh and until dismissed', () => {
    let s = initialSwUpdateState;
    expect(shouldShowUpdateBanner(s)).toBe(false);
    s = swUpdateReducer(s, { type: 'need-refresh' });
    expect(shouldShowUpdateBanner(s)).toBe(true);
    s = swUpdateReducer(s, { type: 'dismiss' });
    expect(shouldShowUpdateBanner(s)).toBe(false);
  });
  it('offline-ready alone never shows the update banner (no surprise reloads)', () => {
    const s = swUpdateReducer(initialSwUpdateState, { type: 'offline-ready' });
    expect(s.offlineReady).toBe(true);
    expect(shouldShowUpdateBanner(s)).toBe(false);
  });
  it('a newer version re-shows the banner after a dismiss', () => {
    let s = swUpdateReducer(initialSwUpdateState, { type: 'need-refresh' });
    s = swUpdateReducer(s, { type: 'dismiss' });
    s = swUpdateReducer(s, { type: 'need-refresh' });
    expect(shouldShowUpdateBanner(s)).toBe(true);
  });
});

describe('urlBase64ToUint8Array (VAPID key conversion)', () => {
  it('round-trips a base64url key', () => {
    const bytes = urlBase64ToUint8Array('AQIDBA');
    expect(Array.from(bytes)).toEqual([1, 2, 3, 4]);
    expect(urlBase64ToUint8Array('')).toEqual(new Uint8Array(0));
  });
});

describe('offline queue v2 (searches + missions)', () => {
  function memoryStorage(): Storage {
    const map = new Map<string, string>();
    return {
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => void map.set(k, v),
      removeItem: (k) => void map.delete(k),
      clear: () => map.clear(),
      key: () => null,
      length: 0,
    } as Storage;
  }

  it('enqueues missions with an idempotency key and migrates the legacy search queue', () => {
    const storage = memoryStorage();
    storage.setItem('radar-offline-queue', JSON.stringify(['stare zapytanie']));
    const q = enqueue({ kind: 'mission', payload: { goal: 'Zbadaj rynek X' } }, storage);
    expect(q).toHaveLength(2);
    expect(q[0]).toMatchObject({ kind: 'search', payload: { query: 'stare zapytanie' } });
    expect(q[1]).toMatchObject({ kind: 'mission', payload: { goal: 'Zbadaj rynek X' } });
    expect(q[1]!.idempotencyKey).toMatch(/^web-offline-/);
    expect(storage.getItem('radar-offline-queue')).toBeNull();
  });

  it('flush sends searches and missions, keeps failures queued, records sync status', async () => {
    const storage = memoryStorage();
    enqueue({ kind: 'search', payload: { query: 'q1' } }, storage);
    enqueue({ kind: 'mission', payload: { goal: 'g1' } }, storage);
    const calls: { url: string; body: string; idem?: string }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url: String(url), body: String(init?.body ?? ''), idem: (init?.headers as Headers | undefined)?.get?.('Idempotency-Key') ?? undefined });
        return { ok: true, status: 200, json: async () => ({}) } as Response;
      }),
    );
    const status = await flushQueue(storage);
    expect(status.lastResult).toBe('sent:2');
    expect(readQueue(storage)).toHaveLength(0);
    expect(calls.map((c) => c.url)).toEqual(['/v1/search', '/v1/missions']);
    expect(calls[1]!.idem).toMatch(/^web-offline-/);

    enqueue({ kind: 'search', payload: { query: 'q2' } }, storage);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) }) as unknown as Response),
    );
    const status2 = await flushQueue(storage);
    expect(status2.lastResult).toBe('sent:0,failed:1');
    expect(readQueue(storage)).toHaveLength(1);
    expect(readSyncStatus(storage).lastResult).toBe('sent:0,failed:1');
    vi.unstubAllGlobals();
  });
});
