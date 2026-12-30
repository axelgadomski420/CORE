import type { CallPersona, CallPhase } from '../phonebook.js';

/**
 * CF-35c: trwały magazyn aktywnych rozmów obiektu sygnalizacji.
 *
 * Wady z weryfikacji przeglądarkowej 0.70.2 (2026-12-30): stan
 * rozmowy żył wyłącznie w pamięci instancji DO (Map). Instancja DO
 * z hibernującymi WebSocketami jest rutynowo ewikowana między
 * zdarzeniami — po przebudzeniu mapa była pusta, więc:
 *  - przekierowanie do HALO w trakcie rozmowy rozpoczętej przez
 *    /v1/calls/start zwracało „nie ma aktywnej rozmowy z CORE",
 *  - komunikaty WS (accept / bye) rozmowy nie znajdowały,
 *  - historia dostawała domknięcia z błędnym czasem trwania.
 *
 * Rekord rozmowy żyje więc w storage obiektu (przeżywa ewikcję
 * i hibernację); pamięć instancji nie jest źródłem prawdy o żadnej
 * rozmowie. Moduł nie importuje runtime'u Workers — testuje się go
 * na fałszywym storage'u, także scenariusz „nowa instancja na tym
 * samym storage" (restart DO).
 */

export interface CallRecord {
  callId: string;
  accountId: string;
  persona: CallPersona;
  direction: 'in' | 'out';
  kind: 'call' | 'test';
  phase: CallPhase;
  createdAt: number;
  /** Kiedy konto straciło OSTATNI socket WS w trakcie aktywnej
   * rozmowy (ms epoch) — podstawa domknięcia po karencji z czasem
   * końca równym tej chwili, nie chwili domknięcia. Null, gdy
   * klient jest obecny albo rozmowa jeszcze nieaktywna. */
  socketGoneAt: number | null;
}

/** Minimalny kontrakt storage'u DO (DurableObjectStorage spełnia
 * go wprost; testy podstawiają implementację na Map). */
export interface CallKvStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
  list<T = unknown>(options?: { prefix?: string }): Promise<Map<string, T>>;
}

const KEY_PREFIX = 'call:';

export class CallStore {
  constructor(private readonly storage: CallKvStorage) {}

  async put(call: CallRecord): Promise<void> {
    await this.storage.put(KEY_PREFIX + call.callId, call);
  }

  async get(callId: string): Promise<CallRecord | null> {
    const found = await this.storage.get<CallRecord>(KEY_PREFIX + callId);
    return found ?? null;
  }

  async delete(callId: string): Promise<void> {
    await this.storage.delete(KEY_PREFIX + callId);
  }

  /** Wszystkie niedokończone rozmowy (rekordy zakończone są
   * usuwane przy domknięciu, więc storage trzyma tylko aktywne). */
  async all(): Promise<CallRecord[]> {
    const entries = await this.storage.list<CallRecord>({ prefix: KEY_PREFIX });
    return [...entries.values()];
  }

  async activeForAccount(accountId: string): Promise<CallRecord | null> {
    const all = await this.all();
    return all.find((c) => c.accountId === accountId && c.phase !== 'ended') ?? null;
  }
}
