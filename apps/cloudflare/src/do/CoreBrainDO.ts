import { DurableObject } from 'cloudflare:workers';
import { appendAudit, nowIso } from '../db.js';
import { wrapEnvDb } from '../governor.js';
import type { Env } from '../providers.js';
import {
  appendCoreTurn,
  buildCoreTools,
  createCoreSession,
  endCoreSession,
  executeCoreToolCall,
  findIntegrationForApp,
  getCoreBalance,
  invokeIntegration,
  loadCoreSession,
  minutesGateApplies,
  requireMinutes,
  requireTurnMinutes,
  resolveCallType,
  safeParseAttachments,
  toolCallDto,
  type CoreCallType,
} from '../core.js';
import type { ChatMessage, ChatToolCall } from '../egress.js';
import { buildCoreSystemPrompt, runChatTurn, VISION_MODELS, VISION_PROVIDERS } from '../core-models.js';
import { contentCarriesAttachmentText, prepareAttachments, type PreparedAttachments } from '../attachments.js';
import { HttpError } from '../auth.js';
import { chatTurnTailFacts, schedulePredictionTail } from '../scenarios.js';
import { assembleContextPack } from '../context.js';
import { assertTestQueryBudget } from '../testplan.js';

/**
 * CF-11 — CoreBrainDO: the live state of ONE CORE conversation
 * session (owner's CORE master prompt §2: the Durable Object holds
 * the active session and the conversation context).
 *
 * One object per session (the Worker addresses it by session id).
 * Its own SQLite holds the meta row (organization, application,
 * mode, generation counters) and the turn log; every turn is ALSO
 * mirrored into D1 core_turns, because the queue consumer, the PWA
 * and the audit read D1 — the DO is the live authority for
 * in-flight state, D1 is the durable record.
 *
 * Barge-in: a turn runs under a generation number. POST /barge-in
 * records the current generation as cancelled in the object's
 * storage. The turn checks the flag while the model works (the
 * router polls it) and again before appending its answer: a
 * cancelled generation's answer is DISCARDED — never appended to
 * the history, never returned as the session's reply. This works
 * because a Durable Object's handlers interleave at awaits (the
 * reason input gates exist): the barge-in request is served while
 * the turn waits on the provider, and the flag it writes is the
 * first thing the resumed turn reads.
 *
 * The DO is reachable only through the Worker's CORE_BRAIN binding
 * — never from the public internet — and the Worker authenticates
 * the API key and resolves the organization/application before any
 * call lands here. The meta row pins the session to that
 * organization: a mismatched call is refused.
 */

interface SessionMeta {
  session_id: string;
  organization_id: string;
  application_id: string;
  api_key_id: string;
  mode: 'voice' | 'text';
  /** CF-12: the minute pools this session draws from. */
  call_type: CoreCallType;
  generation: number;
  barge_generation: number;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
}

export class CoreBrainDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    // CF-12: the session object's D1 writes pass through the
    // global write governor like every other entry point (the
    // wrapped env is what super() stores as this.env).
    super(ctx, wrapEnvDb(env));
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(
        `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS turns (
           generation INTEGER NOT NULL,
           role TEXT NOT NULL,
           content TEXT NOT NULL,
           provider TEXT,
           model TEXT,
           attachments_json TEXT,
           created_at TEXT NOT NULL
         );`,
      );
      // 0.72.0: obiekty sprzed przyrostu mają turns bez kolumny
      // załączników — dokładamy ją migracją w miejscu; druga
      // próba (kolumna już jest) pada i jest ignorowana.
      try {
        this.ctx.storage.sql.exec('ALTER TABLE turns ADD COLUMN attachments_json TEXT');
      } catch {
        /* kolumna już istnieje */
      }
    });
  }

  private getMeta(): SessionMeta | null {
    const rows = this.ctx.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'session'").toArray();
    return rows.length > 0 ? (JSON.parse(rows[0]!.value) as SessionMeta) : null;
  }

  private setMeta(meta: SessionMeta): void {
    this.ctx.storage.sql.exec("INSERT INTO meta (key, value) VALUES ('session', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", JSON.stringify(meta));
  }

  private isCancelled(generation: number): boolean {
    const meta = this.getMeta();
    return meta !== null && meta.barge_generation >= generation;
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/$/, '') || '/';
    try {
      if (path === '/init' && req.method === 'POST') return await this.handleInit(req);
      if (path === '/turn' && req.method === 'POST') return await this.handleTurn(req);
      if (path === '/barge-in' && req.method === 'POST') return await this.handleBargeIn();
      if (path === '/end' && req.method === 'POST') return await this.handleEnd();
      if (path === '/state' && req.method === 'GET') return this.handleState();
      return json({ error: { code: 'not_found', message: `No DO route for ${req.method} ${path}` } }, 404);
    } catch (e) {
      const status = typeof (e as { status?: unknown }).status === 'number' ? ((e as { status: number }).status) : 500;
      const code = typeof (e as { code?: unknown }).code === 'string' ? ((e as { code: string }).code) : 'internal_error';
      // Szczegół wyjątku zostaje po stronie serwera (log), nigdy u klienta —
      // stała koperta błędu jak w standardzie rodziny (LEGAL: {error:'internal'}).
      // Wcześniej odpowiedź niosła e.message (analiza kodu 2026-12-18, pozycja 9).
      console.error('core_brain_do_error', e instanceof Error ? e.message : String(e));
      return json({ error: { code, message: 'Internal error' } }, status);
    }
  }

  private async handleInit(req: Request): Promise<Response> {
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return json({ error: { code: 'invalid_body', message: 'JSON body required' } }, 400);
    const organizationId = String(body['organization_id'] ?? '');
    const applicationId = String(body['application_id'] ?? '');
    const apiKeyId = String(body['api_key_id'] ?? '');
    const mode = body['mode'] === 'voice' ? 'voice' : 'text';
    if (!organizationId || !applicationId || !apiKeyId) {
      return json({ error: { code: 'invalid_body', message: 'organization_id, application_id and api_key_id are required' } }, 400);
    }
    const existing = this.getMeta();
    if (existing) {
      if (existing.organization_id !== organizationId) {
        return json({ error: { code: 'session_org_mismatch', message: 'This session object belongs to another organization' } }, 409);
      }
      const session = await loadCoreSession(this.env.DB, organizationId, existing.session_id);
      return json({ session_id: session.id, created: false });
    }
    // Minutes are checked BEFORE the session exists (owner's rule:
    // no balance, no conversation — a hard 402, not a session that
    // dies on its first turn), per call type since CF-12 — VOICE
    // ONLY since the owner's 2026-12-16 decision: text sessions
    // (the control-panel chat) are never gated by the pools. The
    // Worker addresses this object by the session id it generated,
    // so the D1 row carries that id.
    const callType = resolveCallType(mode, body['call_type']);
    if (minutesGateApplies(mode)) await requireMinutes(this.env.DB, organizationId, callType);
    const requestedId = typeof body['session_id'] === 'string' && /^[0-9a-f-]{36}$/.test(body['session_id']) ? body['session_id'] : undefined;
    const session = await createCoreSession(this.env.DB, { organizationId, applicationId, apiKeyId, mode, callType, ...(requestedId ? { id: requestedId } : {}) });
    this.setMeta({ session_id: session.id, organization_id: organizationId, application_id: applicationId, api_key_id: apiKeyId, mode, call_type: callType, generation: 0, barge_generation: -1 });
    await appendAudit(this.env.DB, {
      organizationId,
      actorType: 'api_key',
      action: 'core.session_started',
      entityType: 'core_session',
      entityId: session.id,
      metadata: { mode, engine: 'durable_object' },
    });
    return json({ session_id: session.id, created: true }, 201);
  }

  private requireSession(): { meta: SessionMeta } | { error: Response } {
    const meta = this.getMeta();
    if (!meta) return { error: json({ error: { code: 'session_not_initialized', message: 'Call /init first' } }, 409) };
    return { meta };
  }

  private async handleTurn(req: Request): Promise<Response> {
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    // 0.72.0: tura strumieniowa (SSE) — ta sama logika tury
    // (runTurn niżej), inny transport odpowiedzi: fragmenty
    // tekstu płyną zdarzeniami delta, domknięcie zdarzeniem
    // done o DOKŁADNIE tym samym kształcie co odpowiedź
    // klasyczna, a odrzucenie zdarzeniem error.
    if (body?.['stream'] === true) return this.handleTurnStream(body);
    const r = await this.runTurn(body, undefined);
    return json(r.payload, r.httpStatus);
  }

  private handleTurnStream(body: Record<string, unknown>): Response {
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const writer = writable.getWriter();
    const enc = new TextEncoder();
    const send = async (event: string, data: unknown): Promise<void> => {
      try {
        await writer.write(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      } catch {
        /* klient zamknął strumień — tura kończy się w tle (waitUntil) i zapisuje jak klasyczna */
      }
    };
    const work = (async () => {
      try {
        const r = await this.runTurn(body, {
          onTextDelta: (d) => send('delta', { text: d }),
          onStreamReset: () => send('reset', {}),
        });
        if ((r.payload as { error?: unknown })['error'] !== undefined) await send('error', r.payload);
        else await send('done', r.payload);
      } catch (e) {
        // HttpError niesie własny kod i ludzki komunikat (m.in.
        // odrzucenia załączników z src/attachments.ts) — strumień
        // pokazuje go wprost; pozostałe wyjątki degradują do
        // stałej koperty jak w fetch().
        if (e instanceof HttpError) {
          await send('error', { error: { code: e.code, message: e.message } });
        } else {
          console.error('core_brain_do_stream_error', e instanceof Error ? e.message : String(e));
          await send('error', { error: { code: 'internal_error', message: 'Internal error' } });
        }
      } finally {
        try {
          await writer.close();
        } catch {
          /* strumień już zamknięty */
        }
      }
    })();
    this.ctx.waitUntil(work);
    return new Response(readable, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' },
    });
  }

  private async runTurn(
    body: Record<string, unknown> | null,
    emit: { onTextDelta: (delta: string) => void | Promise<void>; onStreamReset: () => void | Promise<void> } | undefined,
  ): Promise<{ httpStatus: number; payload: Record<string, unknown> }> {
    const meta = this.getMeta();
    if (!meta) return { httpStatus: 409, payload: { error: { code: 'session_not_initialized', message: 'Call /init first' } } };
    const text = typeof body?.['text'] === 'string' ? body['text'] : '';
    const attachmentsRaw = body?.['attachments'];
    const hasAttachments = attachmentsRaw !== undefined && attachmentsRaw !== null && (!Array.isArray(attachmentsRaw) || attachmentsRaw.length > 0);
    if (!text.trim() && !hasAttachments) return { httpStatus: 400, payload: { error: { code: 'invalid_body', message: 'text is required' } } };
    const db = this.env.DB;
    const session = await loadCoreSession(db, meta.organization_id, meta.session_id);
    if (session.status !== 'open') {
      return { httpStatus: 409, payload: { error: { code: 'session_ended', message: 'This CORE session has ended; start a new one' } } };
    }
    // Minutes BEFORE the turn (owner's hard rule), in the
    // session's call type pools (CF-12) — voice turns only since
    // 2026-12-16; text turns pass through the same seam ungated
    // and only read the balance for the response.
    const callType: CoreCallType = meta.call_type ?? resolveCallType(meta.mode);
    const balanceBefore = await requireTurnMinutes(db, meta.organization_id, meta.mode, callType);
    // CF-23: the test plan's daily query fuse (a no-op for every
    // organization without an active test plan).
    await assertTestQueryBudget(db, meta.organization_id);
    // 0.72.0: załączniki PRZED zapisem tury (jak ścieżka D1) —
    // odrzucony załącznik nie zostawia śladu w żadnym z logów.
    const prepared: PreparedAttachments | null = attachmentsRaw !== undefined && attachmentsRaw !== null
      ? await prepareAttachments(this.env, { organizationId: meta.organization_id, actorId: meta.api_key_id, sessionId: meta.session_id }, attachmentsRaw)
      : null;
    const userContent = text + (prepared?.persistedSuffix ?? '');
    const generation = meta.generation + 1;
    meta.generation = generation;
    this.setMeta(meta);
    await db.prepare('UPDATE core_sessions SET generation = ?, updated_at = ? WHERE id = ?').bind(generation, nowIso(), meta.session_id).run();
    this.ctx.storage.sql.exec(
      'INSERT INTO turns (generation, role, content, attachments_json, created_at) VALUES (?, ?, ?, ?, ?)',
      generation,
      'user',
      userContent,
      prepared ? JSON.stringify(prepared.metas) : null,
      nowIso(),
    );
    await appendCoreTurn(db, {
      sessionId: meta.session_id,
      organizationId: meta.organization_id,
      generation,
      role: 'user',
      content: userContent,
      ...(prepared ? { attachments: prepared.metas } : {}),
    });

    // Optional explicit tool call first: the integration runs
    // through the egress gateway, its filler phrase is what the
    // assistant "says" while waiting, and its result joins the
    // conversation as a tool turn before the model answers.
    let fillerPhrase: string | null = null;
    let toolResult: Record<string, unknown> | null = null;
    const toolCall = (body?.['tool_call'] ?? null) as { tool_name?: string; arguments?: Record<string, unknown> } | null;
    if (toolCall && typeof toolCall.tool_name === 'string') {
      const integration = await findIntegrationForApp(db, meta.organization_id, meta.application_id, toolCall.tool_name);
      if (!integration) {
        return { httpStatus: 404, payload: { error: { code: 'tool_not_registered', message: `Tool '${toolCall.tool_name}' is not registered for this application in this organization` } } };
      }
      const invoked = await invokeIntegration(this.env, {
        organizationId: meta.organization_id,
        applicationId: meta.application_id,
        actorId: meta.api_key_id,
        integration,
        params: toolCall.arguments ?? {},
        sessionId: meta.session_id,
      });
      fillerPhrase = invoked.fillerPhrase;
      toolResult = { ...toolCallDto(invoked.toolCall), mode: invoked.mode };
      const toolContent = `[integration ${integration.tool_name} status=${invoked.toolCall.status}] ${(invoked.toolCall.response_excerpt ?? '').slice(0, 1000)}`;
      this.ctx.storage.sql.exec('INSERT INTO turns (generation, role, content, created_at) VALUES (?, ?, ?, ?)', generation, 'tool', toolContent, nowIso());
      await appendCoreTurn(db, {
        sessionId: meta.session_id,
        organizationId: meta.organization_id,
        generation,
        role: 'tool',
        content: toolContent,
        fillerPhrase,
      });
    }

    const history = this.ctx.storage.sql
      .exec<{ role: string; content: string }>('SELECT role, content FROM turns ORDER BY rowid ASC')
      .toArray();
    // CF-18 CONTEXT: assemble the context pack from the freshest
    // state (brief + hourly learn deltas + per-question retrieval
    // + live counters) and place it right after the system
    // prompt. Assembly failure never blocks the turn — the turn
    // proceeds with no pack rather than not at all.
    let contextPackText: string | null = null;
    try {
      const lastUser = [...history].reverse().find((t) => t.role === 'user');
      const balance = await getCoreBalance(db, meta.organization_id).catch(() => null);
      const pack = await assembleContextPack(db, {
        organizationId: meta.organization_id,
        userText: lastUser?.content ?? '',
        sessionId: meta.session_id,
        runId: `turn:${meta.session_id}:${generation}`,
        live: balance
          ? { agentsActive: balance.agents_active, minutesLimitTotal: balance.minutes_limit_total, minutesUsedTotal: balance.minutes_used_total }
          : null,
      });
      if (pack.items.length > 0) contextPackText = pack.text;
    } catch (e) {
      console.error('context pack assembly failed:', e instanceof Error ? e.message : String(e));
    }
    const messages: ChatMessage[] = [
      { role: 'system' as const, content: buildCoreSystemPrompt(meta.mode) },
      ...(contextPackText ? [{ role: 'system' as const, content: contextPackText }] : []),
      ...history.map((t) => ({ role: t.role === 'assistant' ? ('assistant' as const) : ('user' as const), content: t.content })),
    ];
    // 0.72.0: zdjęcie bieżącej tury + strażnik treści załączników
    // — identycznie jak ścieżka D1 (src/core.ts runCoreTurnD1).
    if (prepared?.imageDataUrl) {
      const lastUser = [...messages].reverse().find((mm) => mm.role === 'user');
      if (lastUser) {
        lastUser.imageDataUrl = prepared.imageDataUrl;
        if (!text.trim()) {
          lastUser.content = 'Przyjrzyj się załączonemu zdjęciu i opowiedz, co na nim widać. Jeśli widać na nim tekst, przeczytaj go wprost.';
        }
      }
    }
    const attachmentGuard = Boolean(prepared?.carriesUserContent) || history.some((t) => contentCarriesAttachmentText(t.content));
    // CF-12: model-driven function calling — the organization's
    // tools are offered unless this turn already ran an explicit
    // tool call (the CF-11 path). Tool results persist into both
    // histories (DO log + D1 mirror) as tool turns.
    // 0.72.0: tura ze zdjęciem jedzie trasą wizji bez narzędzi.
    const tools = toolCall || prepared?.visionOnly ? [] : await buildCoreTools(db, meta.organization_id, meta.application_id, this.env.ADMIN_EMAIL);
    const result = await runChatTurn(this.env, {
      organizationId: meta.organization_id,
      sessionId: meta.session_id,
      generation,
      messages,
      voiceMode: meta.mode === 'voice',
      ...(typeof body?.['provider'] === 'string' ? { preferredProvider: body['provider'] } : {}),
      ...(prepared?.visionOnly ? { onlyProviders: VISION_PROVIDERS, modelOverrides: VISION_MODELS } : {}),
      ...(attachmentGuard ? { excludeProviders: ['nvidia'] as const, freeOnly: true } : {}),
      ...(emit ? { onTextDelta: emit.onTextDelta, onStreamReset: emit.onStreamReset } : {}),
      ...(tools.length > 0
        ? {
            tools,
            executeTool: (call: ChatToolCall) =>
              executeCoreToolCall(this.env, {
                organizationId: meta.organization_id,
                applicationId: meta.application_id,
                actorId: meta.api_key_id,
                sessionId: meta.session_id,
                call,
              }),
          }
        : {}),
      isCancelled: async () => this.isCancelled(generation),
    });
    for (const toolTurn of result.toolTurns ?? []) {
      const content = `[integration ${toolTurn.name}] ${toolTurn.content.slice(0, 1000)}`;
      this.ctx.storage.sql.exec('INSERT INTO turns (generation, role, content, created_at) VALUES (?, ?, ?, ?)', generation, 'tool', content, nowIso());
      await appendCoreTurn(db, {
        sessionId: meta.session_id,
        organizationId: meta.organization_id,
        generation,
        role: 'tool',
        content,
        fillerPhrase,
      });
    }
    if (result.status === 'interrupted') {
      // Barge-in won: the answer is discarded — it never enters the
      // history (neither the DO log nor D1), so the conversation
      // continues as if the interrupted generation never spoke.
      return {
        httpStatus: 200,
        payload: {
          session_id: meta.session_id,
          generation,
          status: 'interrupted',
          attempts: result.attempts,
          filler_phrase: fillerPhrase,
          tool_result: toolResult,
          tools_used: result.toolsUsed ?? [],
          minutes_remaining: balanceBefore.minutes_remaining,
        },
      };
    }
    if (result.status === 'failed' || result.text === undefined) {
      return {
        httpStatus: 502,
        payload: {
          session_id: meta.session_id,
          generation,
          status: 'failed',
          error: result.error ?? 'all_providers_unavailable',
          attempts: result.attempts,
          filler_phrase: fillerPhrase,
          tool_result: toolResult,
          tools_used: result.toolsUsed ?? [],
        },
      };
    }
    this.ctx.storage.sql.exec(
      'INSERT INTO turns (generation, role, content, provider, model, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      generation,
      'assistant',
      result.text,
      result.provider ?? null,
      result.model ?? null,
      nowIso(),
    );
    await appendCoreTurn(db, {
      sessionId: meta.session_id,
      organizationId: meta.organization_id,
      generation,
      role: 'assistant',
      content: result.text,
      provider: result.provider ?? null,
      model: result.model ?? null,
      attempts: result.attempts,
      fillerPhrase,
    });
    const balance = await getCoreBalance(db, meta.organization_id);
    // OGON PRZEWIDYWANIA (decyzja właściciela 2026-12-22
    // 13:32): główna praca tury jest domknięta i zapisana —
    // dopiero TERAZ, na samym końcu przepływu, najsłabsze
    // modele mogą obmyśleć, co może się stać i jak temu
    // zapobiec. Wynik to wyłącznie propozycje scenariuszy
    // (proposed) w rejestrze silnika scenariuszy; ogon niczego
    // nie wykonuje. waitUntil: odpowiedź użytkownika nie czeka
    // na ogon, a porażka ogona nigdy nie dotyka tury
    // (schedulePredictionTail nie rzuca).
    this.ctx.waitUntil(
      schedulePredictionTail(this.env, meta.organization_id, {
        source: 'chat_turn',
        sourceId: meta.session_id,
        contextFacts: chatTurnTailFacts(result),
      }),
    );
    return {
      httpStatus: 200,
      payload: {
        session_id: meta.session_id,
        generation,
        status: 'completed',
        reply: result.text,
        provider: result.provider,
        model: result.model,
        attempts: result.attempts,
        filler_phrase: fillerPhrase,
        tool_result: toolResult,
        tools_used: result.toolsUsed ?? [],
        function_calling: result.functionCalling ?? 'not_offered',
        minutes_remaining: balance.minutes_remaining,
      },
    };
  }

  private async handleBargeIn(): Promise<Response> {
    const got = this.requireSession();
    if ('error' in got) return got.error;
    const meta = got.meta;
    // Cancel the CURRENT generation: an in-flight turn polling the
    // flag aborts, and a turn that finishes late discards its
    // answer against the same flag.
    meta.barge_generation = meta.generation;
    this.setMeta(meta);
    await this.env.DB
      .prepare('UPDATE core_sessions SET barge_generation = ?, updated_at = ? WHERE id = ?')
      .bind(meta.barge_generation, nowIso(), meta.session_id)
      .run();
    await appendAudit(this.env.DB, {
      organizationId: meta.organization_id,
      actorType: 'api_key',
      action: 'core.barge_in',
      entityType: 'core_session',
      entityId: meta.session_id,
      metadata: { generation: meta.barge_generation },
    });
    return json({ session_id: meta.session_id, interrupted_generation: meta.barge_generation });
  }

  private async handleEnd(): Promise<Response> {
    const got = this.requireSession();
    if ('error' in got) return got.error;
    const meta = got.meta;
    const session = await loadCoreSession(this.env.DB, meta.organization_id, meta.session_id);
    const { session: settled, chargedMinutes, summaryMode } = await endCoreSession(this.env, session);
    const balance = await getCoreBalance(this.env.DB, meta.organization_id);
    return json({
      session_id: settled.id,
      status: settled.status,
      charged_minutes: chargedMinutes,
      summary_status: settled.summary_status,
      summary_mode: summaryMode,
      balance,
    });
  }

  private handleState(): Response {
    const got = this.requireSession();
    if ('error' in got) return got.error;
    const meta = got.meta;
    const turns = this.ctx.storage.sql
      .exec<{ generation: number; role: string; content: string; provider: string | null; model: string | null; attachments_json: string | null; created_at: string }>(
        'SELECT generation, role, content, provider, model, attachments_json, created_at FROM turns ORDER BY rowid ASC',
      )
      .toArray()
      .map((t) => ({
        generation: t.generation,
        role: t.role,
        content: t.content,
        provider: t.provider,
        model: t.model,
        created_at: t.created_at,
        // 0.72.0: metadane załączników jak w sessionDto (D1).
        ...(t.attachments_json ? { attachments: safeParseAttachments(t.attachments_json) } : {}),
      }));
    return json({
      session_id: meta.session_id,
      organization_id: meta.organization_id,
      application_id: meta.application_id,
      mode: meta.mode,
      generation: meta.generation,
      barge_generation: meta.barge_generation,
      turns,
    });
  }
}
