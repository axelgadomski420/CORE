import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { buildSync } from 'esbuild';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  contentCarriesAttachmentText,
  prepareAttachments,
} from '../src/attachments.js';
import { extractPdfText } from '../src/pdf-text.js';
import type { Env } from '../src/providers.js';

/**
 * 0.72.0-multimodalny-czat — przyrost: odpowiedzi na żywo (SSE)
 * i załączniki czatu (zdjęcie / dokument / nagranie).
 *
 * Harness jak CF-11 (worker.test.ts): prawdziwy bundle Workera
 * w Miniflare, wszystkie migracje, klucz API w D1. Czat jedzie
 * fejkami CF_TEST_MODE=1 (deterministyczne adaptery per dostawca,
 * marker wizji core-fake-vision:<provider>:<hash>), a transkrypcja
 * Groq Whisper trafia do lokalnej fikstury HTTP — dokładnie ten
 * sam kształt odpowiedzi, co prawdziwe API Groq ({ text }).
 *
 * Dowody, które ten plik zostawia:
 *  - tura ze zdjęciem: tylko dostawcy wizji w próbach, meta
 *    załącznika w DTO sesji, bajty obrazu NIE zapisane w D1;
 *  - tura z dokumentem: blok dokumentu w treści tury, NVIDIA
 *    wykluczona z prób (reguła właściciela: treść użytkownika
 *    nigdy do NVIDIA);
 *  - tura z nagraniem: transkrypcja z fikstury w treści tury;
 *  - tura strumieniowa: text/event-stream, zdarzenia delta+done,
 *    obie tury zapisane;
 *  - walidacja: limity i typy odrzucane PO POLSKU, bez zapisu tury;
 *  - ekstraktor PDF: FlateDecode + ToUnicode (bfchar/bfrange).
 */

const here = dirname(fileURLToPath(import.meta.url));
const appDir = join(here, '..');

const KEY = 'rdr_aaaa0001.secret-a-0123456789abcdef0123456789';
const ALL_SCOPES = [
  'sources:read', 'sources:write', 'watch:read', 'watch:write',
  'alerts:read', 'audit:read', 'missions:read', 'missions:write',
  'missions:approve', 'push:read', 'push:write', 'agents:read',
  'learning:read', 'learning:write', 'ai:read', 'admin',
  'core:read', 'core:write',
];

const TRANSCRIPT_FIXTURE = 'Testowa transkrypcja nagrania: właściciel mówi o planach na kwartał.';

let mf: Miniflare;
let db: D1Database;
let server: Server;
let fixtureBase = '';
let persistDir = '';
let sttCount = 0;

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
       VALUES (?, ?, 'multimodal-test', ?, ?, ?, 600, NULL, '2026-12-30T00:00:00.000Z')`,
    )
    .bind(crypto.randomUUID(), org, prefix, hash, JSON.stringify(ALL_SCOPES))
    .run();
}

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c as Buffer));
    req.on('end', () => {
      if (req.url === '/groq/openai/v1/audio/transcriptions') {
        sttCount++;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ text: TRANSCRIPT_FIXTURE }));
      } else {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'fixture: not found' } }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fixture server has no port');
  fixtureBase = `http://127.0.0.1:${address.port}`;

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

  persistDir = mkdtempSync(join(tmpdir(), 'core-multimodal-'));
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: 'core-multimodal',
          compatibilityDate: '2025-09-01',
          env: {
            DB: { type: 'd1', id: 'core-multimodal-test' },
            RATE_LIMITER: { type: 'durable-object', worker: 'core-multimodal', exportName: 'RateLimiter' },
            MISSIONS_WORKFLOW: { type: 'workflow', name: 'core-missions', worker: 'core-multimodal', exportName: 'MissionWorkflow' },
            CORE_BRAIN: { type: 'durable-object', worker: 'core-multimodal', exportName: 'CoreBrainDO' },
            CORE_EVENTS_QUEUE: { type: 'queue', name: 'core-events-queue' },
            CF_TEST_MODE: { type: 'text', value: '1' },
            GROQ_API_KEY: { type: 'text', value: 'test-groq-key' },
            GROQ_BASE_URL: { type: 'text', value: `${fixtureBase}/groq` },
            PEOPLE_HMAC_KEY: { type: 'text', value: 'test-people-hmac-key-mm-0123456789' },
            ADMIN_EMAIL: { type: 'text', value: 'admin@example.test' },
            APP_VERSION: { type: 'text', value: 'test-multimodal' },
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
  await seedKey(KEY, 'org-mm');
}, 180_000);

afterAll(async () => {
  await mf?.dispose();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (persistDir) rmSync(persistDir, { recursive: true, force: true });
});

async function api(path: string, init: RequestInit = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    authorization: `Bearer ${KEY}`,
    ...(init.headers as Record<string, string>),
  };
  const res = await mf.dispatchFetch(`http://radar.local${path}`, { ...init, headers });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, body };
}

async function newSession(): Promise<string> {
  const created = await api('/v1/core/sessions', { method: 'POST', body: JSON.stringify({ mode: 'text' }) });
  expect(created.status).toBe(201);
  return String(created.body['id']);
}

const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64');
// Prawdziwy 1×1 PNG (magic bytes + IHDR) — klasyfikacja po treści.
const PNG_1PX = new Uint8Array(Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
));
const WAV_TINY = (() => {
  const b = new Uint8Array(44);
  b.set([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45], 0); // RIFF....WAVE
  return b;
})();

function buildPdfFixture(): Uint8Array {
  const content = 'BT /F1 12 Tf 72 720 Td (Abc Abc Abc Abc Abc Abc) Tj ET';
  const contentStream = deflateSync(Buffer.from(content, 'latin1'));
  const cmap = [
    '/CIDInit /ProcSet findresource begin',
    '12 dict begin',
    'begincmap',
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
    '1 begincodespacerange',
    '<00> <FF>',
    'endcodespacerange',
    '2 beginbfchar',
    '<41> <0041>',
    '<61> <0061>',
    'endbfchar',
    '1 beginbfrange',
    '<62> <63> <0062>',
    'endbfrange',
    'endcmap',
    'CMapName currentdict /CMap defineresource pop',
    'end',
    'end',
  ].join('\n');
  const parts: string[] = [];
  parts.push('%PDF-1.4\n');
  parts.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  parts.push('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n');
  parts.push('3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n');
  parts.push(`4 0 obj\n<< /Length ${contentStream.length} /Filter /FlateDecode >>\nstream\n`);
  const head = Buffer.from(parts.join(''), 'latin1');
  const tail = Buffer.from(
    `\nendstream\nendobj\n5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /ToUnicode 6 0 R >>\nendobj\n` +
      `6 0 obj\n<< /Length ${Buffer.byteLength(cmap, 'latin1')} >>\nstream\n${cmap}\nendstream\nendobj\n%%EOF\n`,
    'latin1',
  );
  return new Uint8Array(Buffer.concat([head, contentStream, tail]));
}

describe('0.72.0 ekstraktor PDF (jednostkowo)', () => {
  it('czyta strumień FlateDecode i mapuje glify przez ToUnicode (bfchar + bfrange)', async () => {
    const text = await extractPdfText(buildPdfFixture());
    expect(text).toContain('Abc');
  });

  it('PDF bez warstwy tekstu daje pusty wynik (skan = brak tekstu, nie wymysł)', async () => {
    const empty = new TextEncoder().encode('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n');
    expect(await extractPdfText(empty)).toBe('');
  });
});

describe('0.72.0 walidacja załączników (jednostkowo)', () => {
  const ctx = { organizationId: 'org-mm', sessionId: 'sess-unit', actorKeyId: 'key-unit' };

  it('odrzuca plik o nieobsługiwanym typie i fałszywe zdjęcie (magic bytes)', async () => {
    await expect(
      prepareAttachments({} as Env, ctx, [{ name: 'x.exe', mime: 'application/octet-stream', data_base64: b64(new Uint8Array([1, 2, 3])) }]),
    ).rejects.toMatchObject({ code: 'attachment_type_unsupported' });
    await expect(
      prepareAttachments({} as Env, ctx, [{ name: 'fake.png', mime: 'image/png', data_base64: b64(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])) }]),
    ).rejects.toMatchObject({ code: 'attachment_type_unsupported' });
  });

  it('markery treści załącznika są wykrywalne (bramka NVIDIA)', () => {
    expect(contentCarriesAttachmentText('tekst\n\n[Załączony dokument: a.txt]\nabc')).toBe(true);
    expect(contentCarriesAttachmentText('tekst\n\n[Transkrypcja załączonego nagrania: a.wav]\nabc')).toBe(true);
    expect(contentCarriesAttachmentText('zwykła wiadomość')).toBe(false);
  });
});

describe('0.72.0 tury multimodalne przez API', () => {
  it('zakłada agenta i sesję tekstową (DO)', async () => {
    const agent = await api('/v1/core/agents', { method: 'POST', body: JSON.stringify({ label: 'Agent MM' }) });
    expect([200, 201]).toContain(agent.status);
    const id = await newSession();
    expect(id.length).toBeGreaterThan(0);
  });

  it('tura ze zdjęciem: odpowiada model wizyjny, meta w sesji, bajty obrazu nie trafiają do D1', async () => {
    const sessionId = await newSession();
    const turn = await api(`/v1/core/sessions/${sessionId}/turns`, {
      method: 'POST',
      body: JSON.stringify({
        text: 'Co jest na tym zdjęciu?',
        attachments: [{ name: 'test.png', mime: 'image/png', data_base64: b64(PNG_1PX) }],
      }),
    });
    expect(turn.status).toBe(200);
    expect(turn.body['status']).toBe('completed');
    expect(String(turn.body['reply'])).toContain('core-fake-vision:');
    const attempts = (turn.body['attempts'] as { provider: string }[]) || [];
    expect(attempts.length).toBeGreaterThan(0);
    for (const a of attempts) expect(['groq', 'gemini']).toContain(a.provider);

    const detail = await api(`/v1/core/sessions/${sessionId}`);
    const turns = detail.body['turns'] as { role: string; content: string; attachments?: { kind: string; name: string }[] }[];
    expect(turns.map((t) => t.role)).toEqual(['user', 'assistant']);
    expect(turns[0]!.attachments).toEqual([
      expect.objectContaining({ kind: 'image', name: 'test.png', mime: 'image/png' }),
    ]);
    // Lustro D1: metadane są, bajtów obrazu nie ma nigdzie.
    const row = await db
      .prepare('SELECT content, attachments_json FROM core_turns WHERE session_id = ? AND role = ?')
      .bind(sessionId, 'user')
      .first<{ content: string; attachments_json: string | null }>();
    expect(row).not.toBeNull();
    expect(row!.attachments_json).toContain('"kind":"image"');
    expect(row!.content).not.toContain('data:image');
    expect(row!.content).not.toContain(b64(PNG_1PX).slice(0, 24));
  });

  it('tura z dokumentem TXT: blok dokumentu w treści tury i ZERO prób NVIDIA', async () => {
    const sessionId = await newSession();
    const docText = 'Umowa testowa CORE: kwota 1234 zl, termin realizacji 30 dni.';
    const turn = await api(`/v1/core/sessions/${sessionId}/turns`, {
      method: 'POST',
      body: JSON.stringify({
        text: 'Streszcz ten dokument w jednym zdaniu.',
        attachments: [{ name: 'umowa.txt', mime: 'text/plain', data_base64: b64(new TextEncoder().encode(docText)) }],
      }),
    });
    expect(turn.status).toBe(200);
    expect(turn.body['status']).toBe('completed');
    const attempts = (turn.body['attempts'] as { provider: string }[]) || [];
    expect(attempts.length).toBeGreaterThan(0);
    expect(attempts.map((a) => a.provider)).not.toContain('nvidia');
    const detail = await api(`/v1/core/sessions/${sessionId}`);
    const turns = detail.body['turns'] as { role: string; content: string }[];
    expect(turns[0]!.content).toContain('[Załączony dokument: umowa.txt]');
    expect(turns[0]!.content).toContain('kwota 1234 zl');
  });

  it('tura z dokumentem PDF: tekst z warstwy PDF ląduje w rozmowie', async () => {
    const sessionId = await newSession();
    const turn = await api(`/v1/core/sessions/${sessionId}/turns`, {
      method: 'POST',
      body: JSON.stringify({
        text: 'Jaki tekst zawiera ten PDF?',
        attachments: [{ name: 'raport.pdf', mime: 'application/pdf', data_base64: b64(buildPdfFixture()) }],
      }),
    });
    expect(turn.status).toBe(200);
    expect(turn.body['status']).toBe('completed');
    const detail = await api(`/v1/core/sessions/${sessionId}`);
    const turns = detail.body['turns'] as { role: string; content: string }[];
    expect(turns[0]!.content).toContain('[Załączony dokument: raport.pdf]');
    expect(turns[0]!.content).toContain('Abc');
  });

  it('tura z nagraniem: transkrypcja Groq Whisper (fikstura) w treści tury', async () => {
    const sessionId = await newSession();
    const before = sttCount;
    const turn = await api(`/v1/core/sessions/${sessionId}/turns`, {
      method: 'POST',
      body: JSON.stringify({
        text: 'Omów to nagranie.',
        attachments: [{ name: 'notatka.wav', mime: 'audio/wav', data_base64: b64(WAV_TINY) }],
      }),
    });
    expect(turn.status).toBe(200);
    expect(turn.body['status']).toBe('completed');
    expect(sttCount).toBe(before + 1);
    const attempts = (turn.body['attempts'] as { provider: string }[]) || [];
    expect(attempts.map((a) => a.provider)).not.toContain('nvidia');
    const detail = await api(`/v1/core/sessions/${sessionId}`);
    const turns = detail.body['turns'] as { role: string; content: string; attachments?: { kind: string }[] }[];
    expect(turns[0]!.content).toContain('[Transkrypcja załączonego nagrania: notatka.wav]');
    expect(turns[0]!.content).toContain(TRANSCRIPT_FIXTURE);
    expect(turns[0]!.attachments?.[0]).toMatchObject({ kind: 'audio' });
  });

  it('tura strumieniowa: SSE z deltami i zdarzeniem done, obie tury zapisane', async () => {
    const sessionId = await newSession();
    const res = await mf.dispatchFetch(`http://radar.local/v1/core/sessions/${sessionId}/turns`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` },
      body: JSON.stringify({ text: 'Odpowiedz krótko: jak się masz?', stream: true }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const raw = await res.text();
    expect(raw).toContain('event: delta');
    expect(raw).toContain('event: done');
    const doneLine = raw.split('\n').find((l) => l.startsWith('data:') && l.includes('"status"'));
    expect(doneLine).toBeTruthy();
    const detail = await api(`/v1/core/sessions/${sessionId}`);
    const turns = detail.body['turns'] as { role: string }[];
    expect(turns.map((t) => t.role)).toEqual(['user', 'assistant']);
  });

  it('odrzucenia załączników: za dużo, za duży, PDF bez warstwy tekstu — bez zapisu tury', async () => {
    const sessionId = await newSession();
    const txt = { name: 'a.txt', mime: 'text/plain', data_base64: b64(new TextEncoder().encode('abc')) };
    const tooMany = await api(`/v1/core/sessions/${sessionId}/turns`, {
      method: 'POST',
      body: JSON.stringify({ text: 'x', attachments: [txt, txt, txt, txt] }),
    });
    expect(tooMany.status).toBe(400);
    expect((tooMany.body['error'] as { code: string }).code).toBe('attachments_too_many');

    const bigPng = new Uint8Array(600_000);
    bigPng.set(PNG_1PX.slice(0, 8), 0);
    const tooBig = await api(`/v1/core/sessions/${sessionId}/turns`, {
      method: 'POST',
      body: JSON.stringify({ text: 'x', attachments: [{ name: 'duzy.png', mime: 'image/png', data_base64: b64(bigPng) }] }),
    });
    expect(tooBig.status).toBe(400);
    expect((tooBig.body['error'] as { code: string }).code).toBe('attachment_too_large');

    const noTextPdf = new TextEncoder().encode('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n');
    const noText = await api(`/v1/core/sessions/${sessionId}/turns`, {
      method: 'POST',
      body: JSON.stringify({ text: 'x', attachments: [{ name: 'skan.pdf', mime: 'application/pdf', data_base64: b64(noTextPdf) }] }),
    });
    expect(noText.status).toBe(422);
    expect((noText.body['error'] as { code: string }).code).toBe('pdf_no_text_layer');

    const detail = await api(`/v1/core/sessions/${sessionId}`);
    expect((detail.body['turns'] as unknown[]).length).toBe(0);
  });
});
