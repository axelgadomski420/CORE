import { api } from './api.js';

/**
 * Read-through local cache for small list responses (Stage 7 offline):
 * a successful network response is stored with its fetch time; when the
 * network fails, the caller gets the cached copy flagged with `cachedAt`
 * so the UI can honestly label it "offline data from HH:MM" instead of
 * pretending it is live. Only list-sized GET payloads are cached.
 */
export interface CachedResult<T> {
  data: T;
  /** ISO time of the network fetch when `fromCache` is true, else null. */
  cachedAt: string | null;
  fromCache: boolean;
}

const PREFIX = 'radar-list-cache:';

export async function cachedApi<T>(cacheKey: string, path: string, storage: Storage = localStorage): Promise<CachedResult<T>> {
  try {
    const data = await api<T>(path);
    try {
      storage.setItem(PREFIX + cacheKey, JSON.stringify({ at: new Date().toISOString(), data }));
    } catch {
      /* storage full: live data still returned */
    }
    return { data, cachedAt: null, fromCache: false };
  } catch (e) {
    try {
      const raw = storage.getItem(PREFIX + cacheKey);
      if (raw) {
        const parsed = JSON.parse(raw) as { at: string; data: T };
        return { data: parsed.data, cachedAt: parsed.at, fromCache: true };
      }
    } catch {
      /* fall through to the original error */
    }
    throw e;
  }
}

export function formatCacheTime(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}
