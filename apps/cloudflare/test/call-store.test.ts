import { describe, expect, it } from 'vitest';
import { CallStore, type CallKvStorage, type CallRecord } from '../src/do/call-store.js';

/**
 * CF-35c: trwały magazyn rozmów sygnalizacji. Regresja wad 2 i 3
 * z weryfikacji przeglądarkowej 0.70.2 (2026-12-30): stan rozmowy
 * w pamięci instancji DO znikał przy ewikcji/hibernacji, więc
 * przekierowanie do HALO nie znajdowało aktywnej rozmowy z
 * /v1/calls/start, a komunikaty WS (accept/bye) trafiały w pustkę.
 * Tu pilnujemy, że rekord rozmowy przeżywa „restart instancji"
 * (nowy CallStore na tym samym storage) i że magazyn zwraca tylko
 * niedokończone rozmowy właściwego konta.
 */

class FakeStorage implements CallKvStorage {
  map = new Map<string, unknown>();
  async get<T = unknown>(key: string): Promise<T | undefined> {
    return this.map.get(key) as T | undefined;
  }
  async put(key: string, value: unknown): Promise<void> {
    this.map.set(key, value);
  }
  async delete(key: string): Promise<boolean> {
    return this.map.delete(key);
  }
  async list<T = unknown>(options?: { prefix?: string }): Promise<Map<string, T>> {
    const out = new Map<string, T>();
    for (const [k, v] of this.map) {
      if (!options?.prefix || k.startsWith(options.prefix)) out.set(k, v as T);
    }
    return out;
  }
}

function record(patch: Partial<CallRecord> = {}): CallRecord {
  return {
    callId: 'call-1',
    accountId: 'acc-a',
    persona: 'core',
    direction: 'out',
    kind: 'call',
    phase: 'active',
    createdAt: 1_000,
    socketGoneAt: null,
    ...patch,
  };
}

describe('CallStore', () => {
  it('zapis i odczyt rekordu rozmowy', async () => {
    const store = new CallStore(new FakeStorage());
    await store.put(record());
    expect(await store.get('call-1')).toMatchObject({ callId: 'call-1', phase: 'active', persona: 'core' });
    expect(await store.get('nie-ma')).toBeNull();
  });

  it('rekord przeżywa restart instancji (nowy store, ten sam storage)', async () => {
    const storage = new FakeStorage();
    await new CallStore(storage).put(record({ phase: 'active', socketGoneAt: 5_000 }));
    // Ewikcja DO: nowa instancja widzi rozmowę sprzed „restartu" —
    // dokładnie tego brakowało przekierowaniu do HALO.
    const afterRestart = new CallStore(storage);
    expect(await afterRestart.get('call-1')).toMatchObject({ phase: 'active', socketGoneAt: 5_000 });
    expect(await afterRestart.activeForAccount('acc-a')).toMatchObject({ callId: 'call-1' });
  });

  it('activeForAccount pomija zakończone rozmowy i obce konta', async () => {
    const store = new CallStore(new FakeStorage());
    await store.put(record({ callId: 'ended-1', phase: 'ended' }));
    await store.put(record({ callId: 'other', accountId: 'acc-b' }));
    expect(await store.activeForAccount('acc-a')).toBeNull();
    expect(await store.activeForAccount('acc-b')).toMatchObject({ callId: 'other' });
  });

  it('delete usuwa rekord z magazynu (domknięta rozmowa nie wraca)', async () => {
    const storage = new FakeStorage();
    const store = new CallStore(storage);
    await store.put(record());
    await store.delete('call-1');
    expect(await new CallStore(storage).get('call-1')).toBeNull();
    expect(await new CallStore(storage).all()).toHaveLength(0);
  });

  it('all() zwraca wyłącznie rekordy rozmów, nie obce klucze storage', async () => {
    const storage = new FakeStorage();
    await storage.put('co-innego', { x: 1 });
    const store = new CallStore(storage);
    await store.put(record());
    await store.put(record({ callId: 'call-2', accountId: 'acc-b', phase: 'ringing' }));
    const all = await store.all();
    expect(all.map((c) => c.callId).sort()).toEqual(['call-1', 'call-2']);
  });
});
