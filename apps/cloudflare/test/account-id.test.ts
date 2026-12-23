import { describe, expect, it } from 'vitest';
import {
  PUBLIC_ID_MAX,
  PUBLIC_ID_MIN,
  allocatePublicId,
  backfillPublicIds,
  formatPublicId,
  isAllocatablePublicId,
  proposePublicId,
  randomPublicIdCandidate,
} from '../src/account-id.js';

/**
 * CF-28 (2026-12-23): rejestr numeru ID użytkownika ekosystemu —
 * pula darmowa 100–999999 (decyzja właściciela: darmowe ID od 100,
 * strefa 1–99 zastrzeżona), unikalność, spalanie numerów kont
 * zamkniętych i idempotentny backfill. Atrapa D1 emuluje tabelę
 * ecosystem_accounts z indeksem UNIQUE na public_id.
 */

interface FakeRow {
  id: string;
  public_id: number | null;
  created_at: string;
  status: string;
}

class FakeStatement {
  constructor(
    private readonly db: FakeDb,
    private readonly sql: string,
    private readonly params: unknown[] = [],
  ) {}

  bind(...params: unknown[]): FakeStatement {
    return new FakeStatement(this.db, this.sql, params);
  }

  async first<T>(): Promise<T | null> {
    if (this.sql.includes('SELECT public_id FROM ecosystem_accounts WHERE public_id = ?')) {
      const row = this.db.rows.find((r) => r.public_id === this.params[0]);
      return (row ? { public_id: row.public_id } : null) as T | null;
    }
    if (this.sql.includes('SELECT COUNT(*) AS n FROM ecosystem_accounts')) {
      return { n: this.db.rows.length } as T;
    }
    throw new Error(`FakeDb: nieobsłużone first(): ${this.sql}`);
  }

  async all<T>(): Promise<{ results: T[] }> {
    if (this.sql.includes('WHERE public_id IS NULL')) {
      const missing = this.db.rows
        .filter((r) => r.public_id === null)
        .sort((a, b) => a.created_at.localeCompare(b.created_at));
      return { results: missing.map((r) => ({ id: r.id })) as T[] };
    }
    throw new Error(`FakeDb: nieobsłużone all(): ${this.sql}`);
  }

  async run(): Promise<{ meta: { changes: number } }> {
    if (this.sql.startsWith('UPDATE ecosystem_accounts SET public_id = ?')) {
      const [candidate, id] = this.params as [number, string];
      const clash = this.db.rows.some((r) => r.public_id === candidate);
      if (clash) throw new Error('UNIQUE constraint failed: ecosystem_accounts.public_id');
      const row = this.db.rows.find((r) => r.id === id && r.public_id === null);
      if (!row) return { meta: { changes: 0 } };
      row.public_id = candidate;
      return { meta: { changes: 1 } };
    }
    throw new Error(`FakeDb: nieobsłużone run(): ${this.sql}`);
  }
}

class FakeDb {
  readonly rows: FakeRow[] = [];

  add(id: string, publicId: number | null, createdAt: string, status = 'active'): void {
    this.rows.push({ id, public_id: publicId, created_at: createdAt, status });
  }

  prepare(sql: string): FakeStatement {
    return new FakeStatement(this, sql);
  }

  asD1(): D1Database {
    return this as unknown as D1Database;
  }
}

describe('account-id: pula darmowa i strefa zastrzeżona', () => {
  it('kandydaci losowi są zawsze w puli 100–999999, nigdy w strefie 1–99', () => {
    for (let i = 0; i < 2000; i++) {
      const v = randomPublicIdCandidate();
      expect(Number.isInteger(v)).toBe(true);
      expect(v).toBeGreaterThanOrEqual(PUBLIC_ID_MIN);
      expect(v).toBeLessThanOrEqual(PUBLIC_ID_MAX);
    }
  });

  it('isAllocatablePublicId: granice puli i strefa zastrzeżona', () => {
    expect(isAllocatablePublicId(1)).toBe(false);
    expect(isAllocatablePublicId(99)).toBe(false);
    expect(isAllocatablePublicId(100)).toBe(true);
    expect(isAllocatablePublicId(999_999)).toBe(true);
    expect(isAllocatablePublicId(1_000_000)).toBe(false);
    expect(isAllocatablePublicId(100.5)).toBe(false);
  });

  it('formatPublicId: zawsze z kratką', () => {
    expect(formatPublicId(100)).toBe('#100');
    expect(formatPublicId(1234)).toBe('#1234');
    expect(formatPublicId(999_999)).toBe('#999999');
  });
});

describe('account-id: przydział', () => {
  it('proposePublicId pomija zajęte numery', async () => {
    const taken = new Set([100, 101, 102]);
    // Deterministyczny „los": kandydaci spoza zbioru zajętych mają przejść od razu.
    const id = await proposePublicId(async (candidate) => taken.has(candidate));
    expect(taken.has(id)).toBe(false);
    expect(id).toBeGreaterThanOrEqual(100);
  });

  it('proposePublicId rzuca uczciwy błąd, gdy wszystko jest zajęte (wyczerpanie puli)', async () => {
    await expect(proposePublicId(async () => true)).rejects.toMatchObject({ status: 500, code: 'public_id_unavailable' });
  });

  it('allocatePublicId nie przydziela numeru konta zamkniętego (spalanie)', async () => {
    const db = new FakeDb();
    db.add('zamkniete', 555_555, '2026-01-01T00:00:00Z', 'deleted');
    for (let i = 0; i < 25; i++) {
      const id = await allocatePublicId(db.asD1());
      expect(id).not.toBe(555_555);
    }
  });
});

describe('account-id: backfill', () => {
  it('nadaje numery kontom z NULL, pomija te z numerem, jest idempotentny', async () => {
    const db = new FakeDb();
    db.add('stare-z-numerem', 777_777, '2026-01-01T00:00:00Z');
    db.add('stare-bez-1', null, '2026-01-02T00:00:00Z');
    db.add('stare-bez-2', null, '2026-01-03T00:00:00Z');

    const first = await backfillPublicIds(db.asD1());
    expect(first).toEqual({ total: 3, alreadyHad: 1, assigned: 2 });
    const ids = db.rows.map((r) => r.public_id);
    expect(ids.every((v) => v !== null && v >= 100 && v <= 999_999)).toBe(true);
    expect(new Set(ids).size).toBe(3);
    expect(db.rows.find((r) => r.id === 'stare-z-numerem')?.public_id).toBe(777_777);

    const second = await backfillPublicIds(db.asD1());
    expect(second).toEqual({ total: 3, alreadyHad: 3, assigned: 0 });
  });

  it('pusta baza: same zera, bez błędu', async () => {
    const db = new FakeDb();
    await expect(backfillPublicIds(db.asD1())).resolves.toEqual({ total: 0, alreadyHad: 0, assigned: 0 });
  });
});
