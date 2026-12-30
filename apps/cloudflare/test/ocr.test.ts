import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { VISION_PROVIDERS } from '../src/core-models.js';
import { MAX_OCR_IMAGE_BYTES, ocrImageDataUrlFromBody, parseOcrModelOutput } from '../src/ocr.js';

/**
 * 0.73.0-ocr — dedykowany endpoint OCR książeczki zdrowia dla
 * Purre (POST /v1/core/ocr). Harness jak multimodal.test.ts:
 * prawdziwy bundle Workera w Miniflare, wszystkie migracje,
 * klucz API w D1, CF_TEST_MODE=1 (deterministyczne fejki;
 * scenariusz OCR sterowany markerem OCRTEST:* dopisanym do
 * bajtów obrazu — patrz FakeChatAdapter w src/core-models.ts).
 *
 * Dowody, które ten plik zostawia:
 *  - kontrakt: poprawne zdjęcie strony → { text, entries,
 *    warnings } zgodne ze scenariuszem fejka, provider z drabiny
 *    wizji (groq), NVIDIA poza drabiną z definicji;
 *  - uczciwe błędy po polsku: brak klucza = 401, brak zdjęcia
 *    = 400, fałszywy typ pliku = 400, za duży obraz = 400,
 *    zdjęcie nieczytelne = 422;
 *  - zdjęcie bez tekstu książeczki = 200 z pustymi entries
 *    i ostrzeżeniem (nie 500); odpowiedź modelu bez JSON =
 *    200 z samym tekstem i ostrzeżeniem (zero wymyślonych wpisów);
 *  - normalizator: zła data → null + confidence low, nieznany
 *    rodzaj → „inne", otoczka ```json zdejmowana.
 */

const here = dirname(fileURLToPath(import.meta.url));
const appDir = join(here, '..');

const KEY = 'rdr_bbbb0002.secret-b-0123456789abcdef0123456789';
const ALL_SCOPES = [
  'sources:read', 'sources:write', 'watch:read', 'watch:write',
  'alerts:read', 'audit:read', 'missions:read', 'missions:write',
  'missions:approve', 'push:read', 'push:write', 'agents:read',
  'learning:read', 'learning:write', 'ai:read', 'admin',
  'core:read', 'core:write',
];

let mf: Miniflare;
let db: D1Database;
let persistDir = '';

function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = '';
  let inString = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!;
    const next = sql[i + 1] ?? '';
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') { inBlockComment = false; i++; }
      continue;
    }
    if (inString) {
      current += ch;
      if (ch === "'") {
        if (next === "'") { current += next; i++; } else inString = false;
      }
      continue;
    }
    if (ch === '-' && next === '-') { inLineComment = true; i++; continue; }
    if (ch === '/' && next === '*') { inBlockComment = true; i++; continue; }
    if (ch === "'") { inString = true; current += ch; continue; }
    if (ch === ';') {
      if (/^\s*CREATE\s+TRIGGER/i.test(current) && !/\bEND\s*$/i.test(current.trim())) {
        current += ch;
        continue;
      }
      const trimmed = current.trim();
      if (trimmed) statements.push(trimmed);
      current = '';
      continue;
    }
    current += ch;
  }
  const tail = current.trim();
  if (tail) statements.push(tail);
  return statements;
}

async function seedKey(raw: string, org: string): Promise<void> {
  const prefix = /^rdr_([0-9a-f]{8})\./.exec(raw)![0].slice(0, -1);
  const hash = createHash('sha256').update(raw).digest('hex');
  await db
    .prepare(
      `INSERT INTO api_keys (id, organization_id, name, key_prefix, key_hash, scopes, rate_limit_per_minute, revoked_at, created_at)
       VALUES (?, ?, 'ocr-test', ?, ?, ?, 600, NULL, '2026-12-30T00:00:00.000Z')`,
    )
    .bind(crypto.randomUUID(), org, prefix, hash, JSON.stringify(ALL_SCOPES))
    .run();
}

beforeAll(async () => {
  const outdir = join(appDir, '.test-dist');
  buildSync({
    entryPoints: [join(appDir, 'src/index.ts')],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    external: ['cloudflare:workers'],
    outfile: join(outdir, 'worker.mjs'),
    logLevel: 'silent',
  });

  persistDir = mkdtempSync(join(tmpdir(), 'core-ocr-'));
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: 'core-ocr',
          compatibilityDate: '2025-09-01',
          env: {
            DB: { type: 'd1', id: 'core-ocr-test' },
            RATE_LIMITER: { type: 'durable-object', worker: 'core-ocr', exportName: 'RateLimiter' },
            MISSIONS_WORKFLOW: { type: 'workflow', name: 'core-missions', worker: 'core-ocr', exportName: 'MissionWorkflow' },
            CORE_BRAIN: { type: 'durable-object', worker: 'core-ocr', exportName: 'CoreBrainDO' },
            CORE_EVENTS_QUEUE: { type: 'queue', name: 'core-events-queue' },
            CF_TEST_MODE: { type: 'text', value: '1' },
            PEOPLE_HMAC_KEY: { type: 'text', value: 'test-people-hmac-key-ocr-0123456789' },
            ADMIN_EMAIL: { type: 'text', value: 'admin@example.test' },
            APP_VERSION: { type: 'text', value: 'test-ocr' },
          },
          exports: {
            RateLimiter: { type: 'durable-object', storage: 'sqlite' },
            MissionWorkflow: { type: 'workflow', name: 'core-missions' },
            CoreBrainDO: { type: 'durable-object', storage: 'sqlite' },
          },
          manifest: {
            mainModule: 'worker.mjs',
            modulesRoot: outdir,
            modules: {
              'worker.mjs': { type: 'esm', contents: readFileSync(join(outdir, 'worker.mjs'), 'utf8') },
            },
          },
        },
      },
    ],
    resourcePersistencePath: persistDir,
    isolatedResourcePersistencePath: persistDir,
    enableDevRegistry: false,
    logRequests: false,
  });
  await mf.ready;
  db = await mf.getD1Database('DB');
  const migrationsDir = join(appDir, 'migrations');
  for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()) {
    for (const statement of splitSqlStatements(readFileSync(join(migrationsDir, file), 'utf8'))) {
      await db.prepare(statement).run();
    }
  }
  await seedKey(KEY, 'org-ocr');
}, 180_000);

afterAll(async () => {
  await mf?.dispose();
  if (persistDir) rmSync(persistDir, { recursive: true, force: true });
});

async function api(
  path: string,
  init: RequestInit = {},
  withKey = true,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...(withKey ? { authorization: `Bearer ${KEY}` } : {}),
    ...(init.headers as Record<string, string>),
  };
  const res = await mf.dispatchFetch(`http://radar.local${path}`, { ...init, headers });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, body };
}

const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64');
// Prawdziwy 1×1 PNG (magic bytes + IHDR) — walidacja po treści.
const PNG_1PX = new Uint8Array(Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
));

function pngWithMarker(marker: string): Uint8Array {
  const tail = new TextEncoder().encode(marker);
  const out = new Uint8Array(PNG_1PX.length + tail.length);
  out.set(PNG_1PX, 0);
  out.set(tail, PNG_1PX.length);
  return out;
}

const dataUrl = (bytes: Uint8Array): string => `data:image/png;base64,${b64(bytes)}`;

describe('0.73.0 OCR — normalizator odpowiedzi modelu (jednostkowo)', () => {
  it('parsuje JSON w otoczce ```json i zachowuje poprawne wpisy', () => {
    const out = parseOcrModelOutput(
      '```json\n{"unreadable": false, "text": "abc", "entries": [{"kind": "szczepienie", "date": "2026-03-15", "name": "Rabivac", "dose": "1 ml", "notes": null, "confidence": "high"}], "warnings": []}\n```',
    );
    expect(out.kind).toBe('ok');
    if (out.kind === 'ok') {
      expect(out.result.entries).toHaveLength(1);
      expect(out.result.entries[0]).toMatchObject({ kind: 'szczepienie', date: '2026-03-15', name: 'Rabivac', confidence: 'high' });
    }
  });

  it('zła albo nieistniejąca data spada do null z confidence low — nigdy nie jest zgadywana', () => {
    const out = parseOcrModelOutput(
      JSON.stringify({
        text: 'x',
        entries: [
          { kind: 'wizyta', date: '15.03.2026', name: 'Kontrola', dose: null, notes: null, confidence: 'high' },
          { kind: 'zabieg', date: '2026-02-30', name: 'Zabieg', dose: null, notes: null, confidence: 'high' },
        ],
        warnings: [],
      }),
    );
    expect(out.kind).toBe('ok');
    if (out.kind === 'ok') {
      expect(out.result.entries[0]!.date).toBeNull();
      expect(out.result.entries[0]!.confidence).toBe('low');
      expect(out.result.entries[1]!.date).toBeNull();
      expect(out.result.warnings.join(' ')).toContain('datę pominięto');
    }
  });

  it('nieznany rodzaj wpisu spada do „inne", pola tekstowe są czyszczone', () => {
    const out = parseOcrModelOutput(
      JSON.stringify({ text: 'x', entries: [{ kind: 'karma', date: null, name: '  Karma   mokra ', dose: 'null', notes: null, confidence: 'maybe' }], warnings: [] }),
    );
    expect(out.kind).toBe('ok');
    if (out.kind === 'ok') {
      expect(out.result.entries[0]).toMatchObject({ kind: 'inne', name: 'Karma mokra', dose: null, confidence: 'low' });
    }
  });

  it('unreadable=true modelu jest przekazywane wprost; śmieci to unstructured, nie wymysł', () => {
    expect(parseOcrModelOutput('{"unreadable": true, "text": "", "entries": []}').kind).toBe('unreadable');
    const prose = parseOcrModelOutput('Na zdjęciu widać stronę z wpisami.');
    expect(prose.kind).toBe('unstructured');
    expect(parseOcrModelOutput('').kind).toBe('unreadable');
  });

  it('drabina wizji OCR nie zawiera NVIDIA (reguła właściciela)', () => {
    expect(VISION_PROVIDERS).not.toContain('nvidia');
    expect(VISION_PROVIDERS[0]).toBe('groq');
  });
});

describe('0.73.0 OCR — walidacja wejścia (jednostkowo)', () => {
  it('przyjmuje image_data_url i parę image_base64 + mime', () => {
    expect(ocrImageDataUrlFromBody({ image_data_url: dataUrl(PNG_1PX) })).toContain('data:image/png;base64,');
    expect(ocrImageDataUrlFromBody({ image_base64: b64(PNG_1PX), mime: 'image/png' })).toContain('data:image/png;base64,');
  });

  it('odrzuca po polsku: brak ciała, brak zdjęcia, fałszywy typ, za duży obraz', () => {
    expect(() => ocrImageDataUrlFromBody(null)).toThrowError(/wymaga ciała JSON/);
    expect(() => ocrImageDataUrlFromBody({})).toThrowError(/Brak zdjęcia/);
    expect(() => ocrImageDataUrlFromBody({ image_data_url: dataUrl(new Uint8Array([1, 2, 3, 4, 5])) })).toThrowError(/nie jest zdjęciem PNG ani JPG/);
    const big = new Uint8Array(MAX_OCR_IMAGE_BYTES + 16);
    big.set(PNG_1PX.slice(0, 8), 0);
    expect(() => ocrImageDataUrlFromBody({ image_data_url: dataUrl(big) })).toThrowError(/za duże/);
  });
});

describe('0.73.0 OCR — endpoint przez API', () => {
  it('bez klucza aplikacji endpoint jest zamknięty (401)', async () => {
    const res = await api('/v1/core/ocr', { method: 'POST', body: JSON.stringify({ image_data_url: dataUrl(PNG_1PX) }) }, false);
    expect(res.status).toBe(401);
    const status = await api('/v1/core/ocr', { method: 'GET' }, false);
    expect(status.status).toBe(401);
  });

  it('GET status raportuje gotowość drabiny wizji', async () => {
    const res = await api('/v1/core/ocr', { method: 'GET' });
    expect(res.status).toBe(200);
    expect(res.body['status']).toBe('ready');
  });

  it('poprawne zdjęcie strony → kontrakt { text, entries, warnings } z drabiny wizji', async () => {
    const res = await api('/v1/core/ocr', { method: 'POST', body: JSON.stringify({ image_data_url: dataUrl(PNG_1PX) }) });
    expect(res.status).toBe(200);
    expect(res.body['status']).toBe('completed');
    expect(res.body['provider']).toBe('groq');
    expect(String(res.body['text'])).toContain('Rabivac');
    const entries = res.body['entries'] as Array<Record<string, unknown>>;
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ kind: 'szczepienie', date: '2026-03-15', dose: '1 ml', confidence: 'high' });
    expect(entries[1]).toMatchObject({ kind: 'odrobaczenie', date: '2026-04-02', name: 'Drontal Plus' });
    expect(Array.isArray(res.body['warnings'])).toBe(true);
  });

  it('wariant image_base64 + mime działa tak samo', async () => {
    const res = await api('/v1/core/ocr', { method: 'POST', body: JSON.stringify({ image_base64: b64(PNG_1PX), mime: 'image/png' }) });
    expect(res.status).toBe(200);
    expect((res.body['entries'] as unknown[]).length).toBe(2);
  });

  it('zdjęcie nieczytelne → uczciwy 422 po polsku, nie 500', async () => {
    const res = await api('/v1/core/ocr', { method: 'POST', body: JSON.stringify({ image_data_url: dataUrl(pngWithMarker('OCRTEST:unreadable')) }) });
    expect(res.status).toBe(422);
    expect((res.body['error'] as { message?: string })?.message ?? '').toContain('nie da się odczytać');
  });

  it('zdjęcie bez tekstu książeczki → 200, puste entries i ostrzeżenie (nie błąd)', async () => {
    const res = await api('/v1/core/ocr', { method: 'POST', body: JSON.stringify({ image_data_url: dataUrl(pngWithMarker('OCRTEST:empty')) }) });
    expect(res.status).toBe(200);
    expect(res.body['entries']).toEqual([]);
    expect((res.body['warnings'] as string[]).join(' ')).toContain('Nie rozpoznano tekstu');
  });

  it('odpowiedź modelu bez JSON → 200 z samym tekstem i ostrzeżeniem, zero wpisów', async () => {
    const res = await api('/v1/core/ocr', { method: 'POST', body: JSON.stringify({ image_data_url: dataUrl(pngWithMarker('OCRTEST:prose')) }) });
    expect(res.status).toBe(200);
    expect(res.body['entries']).toEqual([]);
    expect(String(res.body['text'])).toContain('bez struktury JSON');
    expect((res.body['warnings'] as string[]).join(' ')).toContain('ustrukturyzowanego odczytu');
  });

  it('walidacja przez API: brak zdjęcia = 400, fałszywy plik = 400, za duży = 400', async () => {
    const noImage = await api('/v1/core/ocr', { method: 'POST', body: JSON.stringify({}) });
    expect(noImage.status).toBe(400);
    const fake = await api('/v1/core/ocr', { method: 'POST', body: JSON.stringify({ image_data_url: dataUrl(new Uint8Array([9, 9, 9, 9, 9, 9])) }) });
    expect(fake.status).toBe(400);
    const big = new Uint8Array(MAX_OCR_IMAGE_BYTES + 16);
    big.set(PNG_1PX.slice(0, 8), 0);
    const tooBig = await api('/v1/core/ocr', { method: 'POST', body: JSON.stringify({ image_data_url: dataUrl(big) }) });
    expect(tooBig.status).toBe(400);
    expect((tooBig.body['error'] as { message?: string })?.message ?? '').toContain('za duże');
  });
});
