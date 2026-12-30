import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../providers.js';
import {
  answerCallLog,
  callTransition,
  finishCallLog,
  markReachable,
  recordTransfer,
  startCallLog,
  type CallPersona,
} from '../phonebook.js';
import { CallStore, type CallRecord } from './call-store.js';
import { sendPushToOrg } from '../push.js';

/**
 * CF-35: sygnalizacja połączeń bazy numerów AXUI (model WhatsApp,
 * migracja 0050, src/phonebook.ts). KOREKTA ZAKRESU właściciela
 * 2026-12-30 06:30: rozmówcami są wyłącznie persony platformy —
 * CORE (rozmowa głosowa użytkownika ze swoim CORE) i HALO
 * (sekretarka). NIE ma połączeń użytkownik↔użytkownik ani książki
 * kontaktów.
 *
 * Jeden globalny obiekt trwały ('axui-calls') trzyma obecność
 * urządzeń konta (WebSocket z aplikacji po zalogowanej sesji
 * ekosystemu; Worker autoryzuje upgrade i przekazuje tożsamość
 * nagłówkami — DO nie ufa klientowi) oraz aktywne rozmowy kont.
 *
 * Kierunki:
 *  - 'in': persona dzwoni do użytkownika na jego numer w aplikacji
 *    (urządzenia dzwonią; offline = nieodebrane + budzenie Web Push).
 *  - 'out': użytkownik dzwoni do persony z aplikacji — persona jest
 *    programowa, połączenie przechodzi od razu w aktywne.
 *
 * Przekierowanie CORE -> HALO w trakcie rozmowy: ten sam pokój, ta
 * sama rozmowa po stronie użytkownika — serwer zapisuje
 * przekierowanie w call_log (recordTransfer), a do aplikacji idzie
 * zdarzenie 'transferred', po którym CORE zapowiada przekierowanie
 * i rozmowę przejmuje HALO swoim głosem sekretarki.
 *
 * Rozmowa głosowa z personą idzie kanałem głosowym aplikacji CORE
 * (ten sam pipeline, co rozmowa głosowa na czacie); sygnalizacja
 * WebRTC (STUN/TURN z /v1/calls/config) zestawia kanał, a ten obiekt
 * trzyma wyłącznie stan połączenia i jego historię — bez treści.
 *
 * CF-35c (naprawa wad z weryfikacji przeglądarkowej 0.70.2):
 *  - stan rozmów żyje w CallStore (storage DO), NIE w pamięci
 *    instancji — ewikcja/hibernacja DO nie kasuje już aktywnych
 *    rozmów, więc transfer znajduje rozmowę rozpoczętą przez
 *    /v1/calls/start, a accept/bye trafiają w swój rekord;
 *  - zamknięcie socketu NIE kończy aktywnej rozmowy od razu:
 *    najpierw karencja (SOCKET_GONE_GRACE_MS) na powrót klienta,
 *    a domknięcie po karencji zapisuje czas końca = chwilę utraty
 *    socketu, więc historia pokazuje rzeczywisty czas trwania,
 *    a nie 0 s ani czas z ogonem karencji;
 *  - dzwoniącego połączenia utrata socketu nie zamyka wcale —
 *    domyka je dopiero timeout dzwonienia (jak w telefonie).
 */

interface WsAttachment {
  accountId: string;
  organizationId: string;
  publicId: number | null;
}

interface ClientMessage {
  type?: string;
  call_id?: string;
  reason?: string;
}

const RING_TIMEOUT_MS = 60_000;
/** Karencja po utracie ostatniego socketu w trakcie aktywnej
 * rozmowy: klient web potrafi zgubić WS na chwilę (przeładowanie
 * karty, sieć, hibernacja) — rozmowa czeka na jego powrót zamiast
 * kończyć się w tej samej sekundzie. */
const SOCKET_GONE_GRACE_MS = 30_000;
/** Twardy limit trwania rozmowy: po 4 h wisząca rozmowa (np. po
 * awarii klienta bez 'bye') jest zamykana, żeby konto nie zostało
 * na zawsze „zajęte". */
const MAX_CALL_MS = 4 * 60 * 60_000;

export class CallSignalingDO extends DurableObject<Env> {
  private readonly store: CallStore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new CallStore(ctx.storage);
  }

  private socketsOf(accountId: string): WebSocket[] {
    const out: WebSocket[] = [];
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as WsAttachment | null;
      if (att && att.accountId === accountId) out.push(ws);
    }
    return out;
  }

  /** Otwarte sockety konta — zamykany socket w webSocketClose nie
   * jest OPEN, więc liczenie po readyState jest odporne na to, czy
   * runtime zdążył go już zdjąć z listy getWebSockets(). */
  private openSocketsOf(accountId: string): WebSocket[] {
    return this.socketsOf(accountId).filter((ws) => ws.readyState === WebSocket.OPEN);
  }

  private send(accountId: string, message: Record<string, unknown>): number {
    let sent = 0;
    for (const ws of this.socketsOf(accountId)) {
      try {
        ws.send(JSON.stringify(message));
        sent++;
      } catch {
        /* martwy socket — hibernacja go posprząta */
      }
    }
    return sent;
  }

  /** Alarm = najbliższy termin spośród żywych rozmów (timeout
   * dzwonienia, karencja po utracie socketu, twardy limit 4 h). */
  private async refreshAlarm(): Promise<void> {
    const calls = await this.store.all();
    let next: number | null = null;
    for (const call of calls) {
      const deadlines: number[] = [call.createdAt + MAX_CALL_MS];
      if (call.phase === 'ringing') deadlines.push(call.createdAt + RING_TIMEOUT_MS + 1_000);
      if (call.phase === 'active' && call.socketGoneAt != null) deadlines.push(call.socketGoneAt + SOCKET_GONE_GRACE_MS);
      for (const d of deadlines) next = next == null ? d : Math.min(next, d);
    }
    try {
      if (next == null) await this.ctx.storage.deleteAlarm();
      else await this.ctx.storage.setAlarm(Math.max(next, Date.now()));
    } catch {
      /* alarm jest tylko budzikiem — jego brak nie psuje rozmów */
    }
  }

  /** Klient konta znów jest obecny (nowy socket albo wiadomość):
   * aktywna rozmowa w karencji wraca do zwykłego trwania. */
  private async notePresence(accountId: string): Promise<void> {
    const call = await this.store.activeForAccount(accountId);
    if (call && call.phase === 'active' && call.socketGoneAt != null) {
      call.socketGoneAt = null;
      await this.store.put(call);
      await this.refreshAlarm();
    }
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === '/persona-call' && req.method === 'POST') {
      const body = (await req.json().catch(() => null)) as { accountId?: string; persona?: string; direction?: string; kind?: string } | null;
      if (!body || !body.accountId) return Response.json({ status: 'target_not_found', call_id: null }, { status: 400 });
      const persona: CallPersona = body.persona === 'halo' ? 'halo' : 'core';
      const direction = body.direction === 'out' ? 'out' : 'in';
      const kind = body.kind === 'test' ? 'test' : 'call';
      const result = await this.startCall({ accountId: body.accountId, persona, direction, kind });
      return Response.json(result);
    }
    if (url.pathname === '/transfer' && req.method === 'POST') {
      const body = (await req.json().catch(() => null)) as { accountId?: string; reason?: string | null } | null;
      if (!body || !body.accountId) return Response.json({ status: 'no_active_core_call', call_id: null }, { status: 400 });
      const result = await this.transferToHalo(body.accountId, body.reason ?? null);
      return Response.json(result, { status: result.status === 'transferred' ? 200 : 409 });
    }
    if (req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
      const accountId = req.headers.get('x-account-id') ?? '';
      const organizationId = req.headers.get('x-organization-id') ?? '';
      const publicIdRaw = req.headers.get('x-public-id');
      if (!accountId) return new Response('missing account', { status: 400 });
      const pair = new WebSocketPair();
      const server = pair[1];
      server.serializeAttachment({ accountId, organizationId, publicId: publicIdRaw ? Number(publicIdRaw) : null } satisfies WsAttachment);
      this.ctx.acceptWebSocket(server);
      // Powrót klienta kasuje karencję jego aktywnej rozmowy.
      // Handshake nie wolno zepsuć błędem storage — stąd try/catch.
      try {
        await this.notePresence(accountId);
      } catch {
        /* obecność i tak wynika z samego socketu */
      }
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    return new Response('not found', { status: 404 });
  }

  private async startCall(input: {
    accountId: string;
    persona: CallPersona;
    direction: 'in' | 'out';
    kind: 'call' | 'test';
  }): Promise<{ status: 'ringing' | 'missed' | 'busy' | 'active'; call_id: string }> {
    const db = this.env.DB;
    if (await this.store.activeForAccount(input.accountId)) {
      const logId = await startCallLog(db, input);
      await finishCallLog(db, logId, { status: 'busy' });
      return { status: 'busy', call_id: logId };
    }
    const logId = await startCallLog(db, input);
    const call: CallRecord = {
      callId: logId,
      accountId: input.accountId,
      persona: input.persona,
      direction: input.direction,
      kind: input.kind,
      phase: 'ringing',
      createdAt: Date.now(),
      socketGoneAt: null,
    };
    await this.store.put(call);
    await this.refreshAlarm();

    if (input.direction === 'out') {
      // Persona jest programowa: „odbiera" od razu, rozmowa aktywna.
      await this.endCall(call, 'accept');
      this.send(input.accountId, { type: 'accepted', call_id: call.callId, persona: input.persona, kind: input.kind });
      return { status: 'active', call_id: call.callId };
    }
    const delivered = this.send(input.accountId, {
      type: 'incoming_call',
      call_id: call.callId,
      persona: input.persona,
      kind: input.kind,
    });
    if (delivered === 0) {
      await this.endCall(call, 'callee_offline');
      const account = await db.prepare('SELECT organization_id FROM ecosystem_accounts WHERE id = ?').bind(input.accountId).first<{ organization_id: string }>();
      if (account) await sendPushToOrg(this.env, account.organization_id, 'incoming_call').catch(() => undefined);
      return { status: 'missed', call_id: call.callId };
    }
    return { status: 'ringing', call_id: call.callId };
  }

  /** Przekierowanie aktywnej rozmowy z CORE do HALO — jedna ciągła
   * rozmowa po stronie użytkownika; zmienia się persona i wpis
   * w historii. Rozmowa jest szukana w trwałym magazynie, więc
   * przekierowanie działa także po ewikcji instancji DO, która
   * rozmowę zestawiła. */
  private async transferToHalo(accountId: string, reason: string | null): Promise<{ status: 'transferred' | 'no_active_core_call'; call_id: string | null }> {
    const call = await this.store.activeForAccount(accountId);
    if (!call || call.phase !== 'active' || call.persona !== 'core') {
      return { status: 'no_active_core_call', call_id: null };
    }
    const ok = await recordTransfer(this.env.DB, call.callId, { to: 'halo', reason });
    if (!ok) return { status: 'no_active_core_call', call_id: null };
    call.persona = 'halo';
    await this.store.put(call);
    this.send(accountId, {
      type: 'transferred',
      call_id: call.callId,
      persona: 'halo',
      announcement: 'Przekierowuję do HALO. Dalszą rozmowę prowadzi HALO — Twoja sekretarka.',
      halo_greeting: 'Tu HALO, Twoja sekretarka. Słucham — w czym mogę pomóc?',
      reason,
    });
    return { status: 'transferred', call_id: call.callId };
  }

  private async endCall(
    call: CallRecord,
    event: 'accept' | 'reject' | 'busy' | 'bye' | 'caller_gone' | 'callee_offline' | 'timeout',
    opts?: { endedAtMs?: number },
  ): Promise<void> {
    const transition = callTransition(call.phase, event);
    if (!transition) return;
    call.phase = transition.phase;
    if (transition.phase === 'active') {
      call.socketGoneAt = null;
      await this.store.put(call);
      await answerCallLog(this.env.DB, call.callId);
      if (call.kind === 'test') await markReachable(this.env.DB, call.accountId);
      await this.refreshAlarm();
      return;
    }
    if (transition.outcome) {
      await finishCallLog(this.env.DB, call.callId, {
        status: transition.outcome,
        endedAt: opts?.endedAtMs != null ? new Date(opts.endedAtMs).toISOString() : undefined,
      });
    }
    await this.store.delete(call.callId);
    await this.refreshAlarm();
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const att = ws.deserializeAttachment() as WsAttachment | null;
    if (!att) return;
    let msg: ClientMessage;
    try {
      msg = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw)) as ClientMessage;
    } catch {
      return;
    }
    switch (msg.type) {
      case 'ping': {
        try { ws.send(JSON.stringify({ type: 'pong' })); } catch { /* noop */ }
        await this.notePresence(att.accountId);
        return;
      }
      case 'accept': {
        const call = msg.call_id ? await this.store.get(msg.call_id) : null;
        if (!call || call.accountId !== att.accountId) return;
        await this.endCall(call, 'accept');
        this.send(att.accountId, { type: 'accepted', call_id: call.callId, persona: call.persona, kind: call.kind });
        return;
      }
      case 'reject': {
        const call = msg.call_id ? await this.store.get(msg.call_id) : null;
        if (!call || call.accountId !== att.accountId) return;
        await this.endCall(call, 'reject');
        return;
      }
      case 'bye': {
        const call = msg.call_id ? await this.store.get(msg.call_id) : null;
        if (!call || call.accountId !== att.accountId) return;
        await this.endCall(call, 'bye');
        this.send(att.accountId, { type: 'bye', call_id: call.callId });
        return;
      }
      case 'transfer': {
        // Przycisk „Przekieruj do HALO" na ekranie rozmowy.
        await this.transferToHalo(att.accountId, typeof msg.reason === 'string' ? msg.reason : null);
        return;
      }
      default:
        return;
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    const att = ws.deserializeAttachment() as WsAttachment | null;
    if (!att) return;
    // Inne urządzenie/karta tego konta nadal jest obecne — nic się
    // nie zmienia (połączenie odbiera dowolna otwarta zakładka).
    if (this.openSocketsOf(att.accountId).length > 0) return;
    const call = await this.store.activeForAccount(att.accountId);
    if (!call) return;
    if (call.phase === 'ringing') {
      // Dzwonienie domknie timeout (missed) — chwilowa utrata
      // socketu nie kasuje szansy na odebranie po powrocie aplikacji.
      return;
    }
    // Aktywna rozmowa: NIE kończymy jej w tej sekundzie (tak
    // powstawały wpisy „odebrane, 0 s"). Zaznaczamy utratę klienta
    // i dajemy karencję na jego powrót; alarm domknie rozmowę
    // z czasem końca równym tej chwili.
    if (call.socketGoneAt == null) {
      call.socketGoneAt = Date.now();
      await this.store.put(call);
    }
    await this.refreshAlarm();
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws);
  }

  /** Dzwonienie bez odbioru kończy się jako nieodebrane; rozmowa
   * bez klienta po karencji domyka się czasem utraty socketu;
   * wisząca aktywna rozmowa po MAX_CALL_MS jest zamykana ochronnie. */
  async alarm(): Promise<void> {
    const now = Date.now();
    for (const call of await this.store.all()) {
      if (call.phase === 'ringing' && now - call.createdAt > RING_TIMEOUT_MS) {
        await this.endCall(call, 'timeout');
        this.send(call.accountId, { type: 'call_ended', call_id: call.callId, reason: 'timeout' });
      } else if (call.phase === 'active' && call.socketGoneAt != null && now - call.socketGoneAt > SOCKET_GONE_GRACE_MS) {
        if (this.openSocketsOf(call.accountId).length === 0) {
          await this.endCall(call, 'caller_gone', { endedAtMs: call.socketGoneAt });
          this.send(call.accountId, { type: 'call_ended', call_id: call.callId, reason: 'client_gone' });
        } else {
          call.socketGoneAt = null;
          await this.store.put(call);
        }
      } else if (call.phase === 'active' && now - call.createdAt > MAX_CALL_MS) {
        await this.endCall(call, 'caller_gone');
        this.send(call.accountId, { type: 'call_ended', call_id: call.callId, reason: 'max_duration' });
      }
    }
    await this.refreshAlarm();
  }
}
