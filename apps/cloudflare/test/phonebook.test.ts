import { describe, expect, it } from 'vitest';
import {
  addVoiceMessage,
  answerCallLog,
  callTransition,
  finishCallLog,
  getOwnEntry,
  getVoiceMessageAudio,
  listCallHistory,
  listVoiceMessages,
  markReachable,
  markVoiceMessageListened,
  normalizePhoneE164,
  ownPhoneDto,
  phoneHash,
  recordTransfer,
  setOwnNumber,
  startCallLog,
} from '../src/phonebook.js';
import { HttpError } from '../src/auth.js';

/**
 * CF-35: rejestr numerów AXUI (migracja 0050, src/phonebook.ts).
 * Korekta zakresu 2026-12-30: rozmówcami są wyłącznie persony CORE
 * i HALO — testy pilnują, że nie ma żadnej powierzchni do innych
 * użytkowników (brak lookup), a historia i skrzynka dotyczą tylko
 * person. FakeDb odtwarza wzorce SQL modułu phonebook na tabelach
 * phone_registry / phone_registry_released / call_log /
 * voice_messages.
 */

interface RegistryRow {
  id: string;
  account_id: string;
  public_id: number;
  phone_e164: string;
  phone_hash: string;
  status: string;
  created_at: string;
  verified_at: string | null;
  updated_at: string;
}
interface ReleasedRow { id: string; account_id: string; phone_e164: string; phone_hash: string; released_at: string; release_after: string }
interface CallRow {
  id: string; account_id: string; persona: string; direction: string; kind: string; status: string;
  transferred_to: string | null; transferred_at: string | null; transfer_reason: string | null;
  created_at: string; answered_at: string | null; ended_at: string | null; duration_s: number | null;
}
interface VmRow {
  id: string; to_account_id: string; persona: string; kind: string; text: string | null;
  audio_base64: string | null; audio_mime: string | null; created_at: string; listened_at: string | null;
}

class FakeStmt {
  constructor(private db: FakeDb, private sql: string, private params: unknown[] = []) {}
  bind(...params: unknown[]): FakeStmt { return new FakeStmt(this.db, this.sql, params); }
  async first<T>(): Promise<T | null> { return this.db.first(this.sql, this.params) as Promise<T | null>; }
  async all<T>(): Promise<{ results: T[] }> { return { results: this.db.all(this.sql, this.params) as T[] }; }
  async run(): Promise<{ meta: { changes: number } }> { return this.db.run(this.sql, this.params); }
}

class FakeDb {
  registry = new Map<string, RegistryRow>();
  released: ReleasedRow[] = [];
  calls = new Map<string, CallRow>();
  vms = new Map<string, VmRow>();

  prepare(sql: string): FakeStmt { return new FakeStmt(this, sql); }
  async batch(stmts: FakeStmt[]): Promise<unknown[]> {
    const out: unknown[] = [];
    for (const st of stmts) out.push(await (st as unknown as { run(): Promise<unknown> }).run());
    return out;
  }

  first(sql: string, p: unknown[]): unknown {
    if (sql.includes('FROM phone_registry WHERE account_id')) return this.registry.get(String(p[0])) ?? null;
    if (sql.includes('FROM phone_registry WHERE phone_hash')) return [...this.registry.values()].find((r) => r.phone_hash === p[0]) ?? null;
    if (sql.includes('FROM phone_registry WHERE public_id')) return [...this.registry.values()].find((r) => r.public_id === p[0]) ?? null;
    if (sql.includes('FROM phone_registry_released')) {
      const hit = this.released.find((r) => r.phone_hash === p[0] && r.release_after > String(p[1]) && r.account_id !== p[2]);
      return hit ? { account_id: hit.account_id } : null;
    }
    if (sql.includes('FROM call_log WHERE id')) return this.calls.get(String(p[0])) ?? null;
    if (sql.includes('FROM voice_messages WHERE id')) {
      const row = this.vms.get(String(p[0]));
      return row && row.to_account_id === p[1] ? row : null;
    }
    throw new Error('FakeDb.first: nieobsłużone SQL: ' + sql);
  }

  all(sql: string, p: unknown[]): unknown[] {
    if (sql.includes('FROM call_log WHERE account_id')) {
      return [...this.calls.values()].filter((r) => r.account_id === p[0]).slice(0, Number(p[1]));
    }
    if (sql.includes('FROM voice_messages WHERE to_account_id')) {
      return [...this.vms.values()].filter((r) => r.to_account_id === p[0]).map((r) => ({ ...r, has_audio: r.audio_base64 ? 1 : 0 }));
    }
    throw new Error('FakeDb.all: nieobsłużone SQL: ' + sql);
  }

  run(sql: string, p: unknown[]): { meta: { changes: number } } {
    if (sql.startsWith('INSERT INTO phone_registry (')) {
      const [id, account_id, public_id, phone_e164, phone_hash, created_at, updated_at] = p as [string, string, number, string, string, string, string];
      this.registry.set(account_id, { id, account_id, public_id, phone_e164, phone_hash, status: 'declared', created_at, verified_at: null, updated_at });
      return { meta: { changes: 1 } };
    }
    if (sql.startsWith('UPDATE phone_registry SET phone_e164')) {
      const [phone_e164, phone_hash, updated_at, account_id] = p as [string, string, string, string];
      const row = this.registry.get(account_id);
      if (row) Object.assign(row, { phone_e164, phone_hash, status: 'declared', verified_at: null, updated_at });
      return { meta: { changes: row ? 1 : 0 } };
    }
    if (sql.startsWith('INSERT INTO phone_registry_released')) {
      const [id, account_id, phone_e164, phone_hash, released_at, release_after] = p as [string, string, string, string, string, string];
      this.released.push({ id, account_id, phone_e164, phone_hash, released_at, release_after });
      return { meta: { changes: 1 } };
    }
    if (sql.startsWith("UPDATE phone_registry SET status = 'reachable'")) {
      const row = this.registry.get(String(p[2]));
      if (row) { row.status = 'reachable'; row.verified_at = row.verified_at ?? String(p[0]); row.updated_at = String(p[1]); return { meta: { changes: 1 } }; }
      return { meta: { changes: 0 } };
    }
    if (sql.startsWith('UPDATE ecosystem_accounts SET phone')) {
      return { meta: { changes: 1 } };
    }
    if (sql.startsWith('INSERT INTO call_log')) {
      const [id, account_id, persona, direction, kind, created_at] = p as [string, string, string, string, string, string];
      this.calls.set(id, { id, account_id, persona, direction, kind, status: 'ringing', transferred_to: null, transferred_at: null, transfer_reason: null, created_at, answered_at: null, ended_at: null, duration_s: null });
      return { meta: { changes: 1 } };
    }
    if (sql.startsWith('UPDATE call_log SET answered_at')) {
      const row = this.calls.get(String(p[1]));
      if (row && row.status === 'ringing') row.answered_at = String(p[0]);
      return { meta: { changes: row ? 1 : 0 } };
    }
    if (sql.startsWith("UPDATE call_log SET persona = 'halo'")) {
      const [transferred_at, transfer_reason, id] = p as [string, string | null, string];
      const row = this.calls.get(id);
      if (row) { row.persona = 'halo'; row.transferred_to = 'halo'; row.transferred_at = transferred_at; row.transfer_reason = transfer_reason; }
      return { meta: { changes: row ? 1 : 0 } };
    }
    if (sql.startsWith('UPDATE call_log SET status')) {
      const [status, answered_at, ended_at, duration_s, id] = p as [string, string | null, string, number | null, string];
      const row = this.calls.get(id);
      if (row) { row.status = status; row.answered_at = answered_at; row.ended_at = ended_at; row.duration_s = duration_s; }
      return { meta: { changes: row ? 1 : 0 } };
    }
    if (sql.startsWith('INSERT INTO voice_messages')) {
      const [id, to_account_id, persona, kind, text, audio_base64, audio_mime, created_at] = p as [string, string, string, string, string | null, string | null, string | null, string];
      this.vms.set(id, { id, to_account_id, persona, kind, text, audio_base64, audio_mime, created_at, listened_at: null });
      return { meta: { changes: 1 } };
    }
    if (sql.startsWith('UPDATE voice_messages SET listened_at')) {
      const row = this.vms.get(String(p[1]));
      if (row && row.to_account_id === p[2] && !row.listened_at) { row.listened_at = String(p[0]); return { meta: { changes: 1 } }; }
      return { meta: { changes: 0 } };
    }
    throw new Error('FakeDb.run: nieobsłużone SQL: ' + sql);
  }
}

const asDb = (db: FakeDb): D1Database => db as unknown as D1Database;
const ACC_A = { id: 'acc-a', public_id: 101, organization_id: 'org-a' };
const ACC_B = { id: 'acc-b', public_id: 202, organization_id: 'org-b' };

describe('normalizePhoneE164', () => {
  it('normalizuje formaty polskie i międzynarodowe', () => {
    expect(normalizePhoneE164('600100200')).toBe('+48600100200');
    expect(normalizePhoneE164('+48 600-100-200')).toBe('+48600100200');
    expect(normalizePhoneE164('0048 600 100 200')).toBe('+48600100200');
    expect(normalizePhoneE164('48600100200')).toBe('+48600100200');
    expect(normalizePhoneE164('+1 202 555 0123')).toBe('+12025550123');
  });
  it('odrzuca śmieci', () => {
    expect(normalizePhoneE164('')).toBeNull();
    expect(normalizePhoneE164('abc')).toBeNull();
    expect(normalizePhoneE164('12345')).toBeNull();
    expect(normalizePhoneE164('+0123')).toBeNull();
  });
  it('hash jest deterministyczny i różny dla różnych numerów', async () => {
    expect(await phoneHash('+48600100200')).toBe(await phoneHash('+48600100200'));
    expect(await phoneHash('+48600100200')).not.toBe(await phoneHash('+48600100201'));
  });
});

describe('rejestr numerów', () => {
  it('wpisuje numer ze statusem declared i pokazuje go tylko właścicielowi', async () => {
    const db = new FakeDb();
    const entry = await setOwnNumber(asDb(db), ACC_A, '600 100 200');
    expect(entry.phone_e164).toBe('+48600100200');
    expect(entry.status).toBe('declared');
    expect(ownPhoneDto(entry)).toMatchObject({ number: '+48600100200', status: 'declared' });
    expect(ownPhoneDto(null)).toBeNull();
  });
  it('drugi użytkownik nie przejmie cudzego numeru (409 phone_taken)', async () => {
    const db = new FakeDb();
    await setOwnNumber(asDb(db), ACC_A, '600100200');
    const err = await setOwnNumber(asDb(db), ACC_B, '+48600100200').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).code).toBe('phone_taken');
  });
  it('zmiana numeru cofa status do declared; zwolniony numer siedzi w karencji dla innych', async () => {
    const db = new FakeDb();
    await setOwnNumber(asDb(db), ACC_A, '600100200');
    await markReachable(asDb(db), ACC_A.id);
    expect((await getOwnEntry(asDb(db), ACC_A.id))?.status).toBe('reachable');
    await setOwnNumber(asDb(db), ACC_A, '600100201');
    expect((await getOwnEntry(asDb(db), ACC_A.id))?.status).toBe('declared');
    const err = await setOwnNumber(asDb(db), ACC_B, '600100200').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).code).toBe('phone_in_carencja');
  });
  it('zły format numeru to 400 invalid_phone', async () => {
    const db = new FakeDb();
    const err = await setOwnNumber(asDb(db), ACC_A, '12').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(400);
  });
});

describe('historia połączeń z personami', () => {
  it('zapisuje rozmowę CORE/HALO z kierunkiem i czasem, bez cudzych danych', async () => {
    const db = new FakeDb();
    const id = await startCallLog(asDb(db), { accountId: ACC_A.id, persona: 'halo', direction: 'out', kind: 'call' });
    await finishCallLog(asDb(db), id, { status: 'completed', answeredAt: new Date().toISOString() });
    const history = await listCallHistory(asDb(db), ACC_A.id);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ persona: 'halo', direction: 'out', status: 'completed' });
    expect(JSON.stringify(history)).not.toContain('+48');
    expect(JSON.stringify(history)).not.toContain(ACC_B.id);
  });
  it('czas trwania liczy się do jawnego endedAt, nie do chwili domknięcia wpisu', async () => {
    // Regresja wady „odebrane, 0 s" z weryfikacji 0.70.2: domknięcie
    // rozmowy po karencji (utrata socketu klienta) musi zapisać
    // rzeczywisty koniec rozmowy, a nie chwilę technicznego zapisu.
    const db = new FakeDb();
    const id = await startCallLog(asDb(db), { accountId: ACC_A.id, persona: 'core', direction: 'out', kind: 'call' });
    await answerCallLog(asDb(db), id);
    const answeredAt = db.calls.get(id)?.answered_at;
    expect(answeredAt).toBeTruthy();
    const endedAt = new Date(Date.parse(answeredAt as string) + 21_000).toISOString();
    await finishCallLog(asDb(db), id, { status: 'completed', endedAt });
    const history = await listCallHistory(asDb(db), ACC_A.id);
    expect(history[0]).toMatchObject({ status: 'completed', ended_at: endedAt, duration_s: 21 });
  });
  it('przekierowanie CORE -> HALO zapisuje kiedy i powód oraz zmienia personę', async () => {
    const db = new FakeDb();
    const id = await startCallLog(asDb(db), { accountId: ACC_A.id, persona: 'core', direction: 'in', kind: 'call' });
    // Bez odebrania przekierowanie nie działa:
    expect(await recordTransfer(asDb(db), id, { to: 'halo' })).toBe(false);
    await answerCallLog(asDb(db), id);
    expect(await recordTransfer(asDb(db), id, { to: 'halo', reason: 'termin do umówienia' })).toBe(true);
    const history = await listCallHistory(asDb(db), ACC_A.id);
    expect(history[0]).toMatchObject({ persona: 'halo', transferred_to: 'halo', transfer_reason: 'termin do umówienia' });
    // Drugie przekierowanie (już HALO) nie działa:
    expect(await recordTransfer(asDb(db), id, { to: 'halo' })).toBe(false);
  });
});

describe('skrzynka wiadomości głosowych person', () => {
  it('notatka HALO po nieodebranym połączeniu: lista, odsłuch, oznaczenie', async () => {
    const db = new FakeDb();
    const id = await addVoiceMessage(asDb(db), { toAccountId: ACC_A.id, persona: 'halo', kind: 'persona_note', text: 'Tu HALO. Oddzwoń, proszę.' });
    const list = await listVoiceMessages(asDb(db), ACC_A.id);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ persona: 'halo', kind: 'persona_note', has_audio: false, listened_at: null });
    expect(await markVoiceMessageListened(asDb(db), ACC_A.id, id)).toBe(true);
    expect((await listVoiceMessages(asDb(db), ACC_A.id))[0]?.['listened_at']).not.toBeNull();
    // Obce konto nie widzi cudzej skrzynki:
    expect(await getVoiceMessageAudio(asDb(db), ACC_B.id, id)).toBeNull();
  });
  it('za duże nagranie audio jest odrzucane (413)', async () => {
    const db = new FakeDb();
    const err = await addVoiceMessage(asDb(db), { toAccountId: ACC_A.id, persona: 'core', kind: 'audio', audioBase64: 'A'.repeat(2_800_001), audioMime: 'audio/webm' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(413);
  });
});

describe('maszyna stanów połączenia', () => {
  it('ringing: accept -> active -> bye = completed', () => {
    expect(callTransition('ringing', 'accept')).toEqual({ phase: 'active', outcome: null });
    expect(callTransition('active', 'bye')).toEqual({ phase: 'ended', outcome: 'completed' });
  });
  it('ringing: reject/offline/timeout dają właściwe wyniki', () => {
    expect(callTransition('ringing', 'reject')).toEqual({ phase: 'ended', outcome: 'rejected' });
    expect(callTransition('ringing', 'callee_offline')).toEqual({ phase: 'ended', outcome: 'missed' });
    expect(callTransition('ringing', 'timeout')).toEqual({ phase: 'ended', outcome: 'missed' });
  });
  it('niedozwolone przejścia zwracają null', () => {
    expect(callTransition('ended', 'accept')).toBeNull();
    expect(callTransition('active', 'timeout')).toBeNull();
  });
});
