import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { RadarApiError, RadarClient, verifyRadarWebhookSignature, type FetchLike } from './index.js';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('RadarClient', () => {
  it('sends the API key as a Bearer header and parses pages', async () => {
    const fetchImpl = vi.fn<FetchLike>(async () =>
      jsonResponse(200, { items: [{ id: 'm1' }], next_cursor: 'abc' }),
    );
    const client = new RadarClient({ baseUrl: 'https://radar.example.com/', apiKey: 'rdr_deadbeef.secret', fetchImpl });
    const page = await client.listMissions({ limit: 5 });
    expect(page.items).toHaveLength(1);
    expect(page.next_cursor).toBe('abc');
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe('https://radar.example.com/v1/integration/missions?limit=5');
    expect((init?.headers as Record<string, string>).authorization).toBe('Bearer rdr_deadbeef.secret');
  });

  it('surfaces insufficient_scope as a typed error with details', async () => {
    const fetchImpl = vi.fn<FetchLike>(async () =>
      jsonResponse(403, {
        error: {
          code: 'insufficient_scope',
          message: "API key lacks the required scope 'missions:read'",
          details: { required_scope: 'missions:read' },
          request_id: 'req_1',
        },
      }),
    );
    const client = new RadarClient({ baseUrl: 'https://radar.example.com', apiKey: 'rdr_deadbeef.secret', fetchImpl });
    await expect(client.listMissions()).rejects.toMatchObject({
      name: 'RadarApiError',
      status: 403,
      code: 'insufficient_scope',
      details: { required_scope: 'missions:read' },
    });
    await expect(client.listMissions()).rejects.toBeInstanceOf(RadarApiError);
  });

  it('createMission sends the Idempotency-Key header', async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => jsonResponse(201, { id: 'm1', status: 'draft' }));
    const client = new RadarClient({ baseUrl: 'https://radar.example.com', apiKey: 'rdr_deadbeef.secret', fetchImpl });
    await client.createMission({ goal: 'Research a company' }, 'idem-12345678');
    const [, init] = fetchImpl.mock.calls[0]!;
    expect((init?.headers as Record<string, string>)['idempotency-key']).toBe('idem-12345678');
    expect(JSON.parse(init?.body as string)).toEqual({ goal: 'Research a company' });
  });

  it('iterateEvents follows cursors until exhausted', async () => {
    const pages = [
      { items: [{ id: 'e1' }], next_cursor: 'c1' },
      { items: [{ id: 'e2' }], next_cursor: null },
    ];
    let call = 0;
    const fetchImpl = vi.fn<FetchLike>(async () => jsonResponse(200, pages[call++]));
    const client = new RadarClient({ baseUrl: 'https://radar.example.com', apiKey: 'rdr_deadbeef.secret', fetchImpl });
    const ids: string[] = [];
    for await (const event of client.iterateEvents()) ids.push(event.id);
    expect(ids).toEqual(['e1', 'e2']);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe('verifyRadarWebhookSignature', () => {
  const secret = 'whsec_test_fixture_secret';
  // Byte-shaped exactly like the worker's emitted body
  // ({ id, type, created_at, data } — apps/worker/src/webhooks.ts) and
  // signed with node:crypto createHmac exactly as the worker signs, so
  // this test pins the worker<->SDK signature contract from both sides.
  const rawBody = JSON.stringify({
    id: 'evt_1',
    type: 'mission.completed',
    created_at: '2025-10-09T12:00:00.000Z',
    data: { mission_id: 'm1', status: 'completed' },
  });
  const timestamp = '1760000000';
  const signature = `sha256=${createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex')}`;

  it('accepts a correctly signed, fresh delivery', async () => {
    await expect(
      verifyRadarWebhookSignature({ secret, rawBody, signatureHeader: signature, timestampHeader: timestamp, nowSeconds: 1760000100 }),
    ).resolves.toBe(true);
  });

  it('rejects a tampered body, a wrong secret and a stale timestamp', async () => {
    await expect(
      verifyRadarWebhookSignature({ secret, rawBody: `${rawBody} `, signatureHeader: signature, timestampHeader: timestamp, nowSeconds: 1760000100 }),
    ).resolves.toBe(false);
    await expect(
      verifyRadarWebhookSignature({ secret: 'whsec_other', rawBody, signatureHeader: signature, timestampHeader: timestamp, nowSeconds: 1760000100 }),
    ).resolves.toBe(false);
    await expect(
      verifyRadarWebhookSignature({ secret, rawBody, signatureHeader: signature, timestampHeader: timestamp, nowSeconds: 1760001000 }),
    ).resolves.toBe(false);
    await expect(
      verifyRadarWebhookSignature({ secret, rawBody, signatureHeader: null, timestampHeader: timestamp, nowSeconds: 1760000100 }),
    ).resolves.toBe(false);
  });
});
