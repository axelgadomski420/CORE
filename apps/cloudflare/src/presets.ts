import { HttpError, type ApiKeyContext } from './auth.js';
import { appendAudit, newId, nowIso } from './db.js';
import type { CoreIntegrationRow } from './core.js';
import type { Env } from './providers.js';

/**
 * CF-12 — integration presets (gaps audit P1-15): the registry
 * mechanism existed since CF-11, but an owner started from an
 * empty form. Presets are seeded TEMPLATES (core_presets, data in
 * migration 0014 — not special code paths): activation creates a
 * normal core_integrations row carrying preset_key + config_json,
 * and the executor applies the preset's one documented behaviour
 * (ICS parsing / CRM field mapping) from that config.
 *
 * Activation honesty: a preset activated WITHOUT its required
 * data (endpoint_url, the required secret NAME) is created with
 * status 'unconfigured' — visible in the API and the PWA, listed
 * by findIntegrationForApp NOWHERE (it filters status='active'),
 * and refused by the executor. Completing the data through
 * POST /v1/core/integrations/:id/configure flips it to 'active'.
 * No preset pretends to work without its operator credentials:
 * the telephony preset in particular reports exactly what the
 * telephony status endpoint has always reported — nothing without
 * a registered, configured bridge.
 */

export interface CorePresetRow {
  preset_key: string;
  name: string;
  description: string;
  tool_name: string;
  method: string;
  parameters_json: string;
  required_secrets_json: string;
  required_fields_json: string;
  config_json: string;
  created_at: string;
}

export function presetDto(r: CorePresetRow, activation?: { integration_id: string; status: string } | null): Record<string, unknown> {
  return {
    preset_key: r.preset_key,
    name: r.name,
    description: r.description,
    tool_name: r.tool_name,
    method: r.method,
    parameters: JSON.parse(r.parameters_json) as unknown,
    required_secrets: JSON.parse(r.required_secrets_json) as string[],
    required_fields: JSON.parse(r.required_fields_json) as string[],
    config: JSON.parse(r.config_json) as Record<string, unknown>,
    activation: activation ?? null,
  };
}

export async function listPresets(db: D1Database, organizationId: string): Promise<Record<string, unknown>[]> {
  const { results } = await db.prepare('SELECT * FROM core_presets ORDER BY preset_key ASC').all<CorePresetRow>();
  const out: Record<string, unknown>[] = [];
  for (const preset of results) {
    const activation = await db
      .prepare('SELECT id, status FROM core_integrations WHERE organization_id = ? AND preset_key = ? ORDER BY created_at DESC LIMIT 1')
      .bind(organizationId, preset.preset_key)
      .first<{ id: string; status: string }>();
    out.push(presetDto(preset, activation ? { integration_id: activation.id, status: activation.status } : null));
  }
  return out;
}

const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]{2,63}$/;

/** What a preset still misses before it may be called: the
 * endpoint (when required) and the required secret NAME. The
 * secret VALUE is never asked for — it lives in the Worker
 * configuration, the registry stores only its name (CF-11 rule). */
export function presetMissingRequirements(
  preset: CorePresetRow,
  input: { endpointUrl?: string | null; authSecretName?: string | null },
): string[] {
  const requiredFields = JSON.parse(preset.required_fields_json) as string[];
  const requiredSecrets = JSON.parse(preset.required_secrets_json) as string[];
  const missing: string[] = [];
  if (requiredFields.includes('endpoint_url') && !input.endpointUrl) missing.push('endpoint_url');
  if (requiredFields.includes('auth_secret_name') && !input.authSecretName) missing.push('auth_secret_name');
  for (const secret of requiredSecrets) {
    if (!input.authSecretName) missing.push(secret);
  }
  return missing;
}

/** Activate a preset for the caller's organization: creates the
 * integration row from the template. Status is 'active' only when
 * every required field/secret name is present, else
 * 'unconfigured'. A second activation of the same preset updates
 * the existing row (the registry is unique per tool_name). */
export async function activatePreset(
  env: Env,
  key: ApiKeyContext,
  presetKey: string,
  body: Record<string, unknown>,
): Promise<{ integration: CoreIntegrationRow; missing: string[]; status: string }> {
  const db = env.DB;
  const preset = await db.prepare('SELECT * FROM core_presets WHERE preset_key = ?').bind(presetKey).first<CorePresetRow>();
  if (!preset) throw new HttpError(404, 'not_found', `Preset '${presetKey}' does not exist`);
  // DOWODY presets: the endpoint of a fixed-endpoint service
  // (Tavily / Firecrawl) is data of the template — config_json
  // carries `endpoint_url` and activation falls back to it when
  // the owner does not supply their own. Owner-supplied values
  // still win and are validated exactly as before.
  const presetConfig = (() => {
    try {
      return JSON.parse(preset.config_json) as Record<string, unknown>;
    } catch {
      return {} as Record<string, unknown>;
    }
  })();
  const endpointUrl =
    typeof body['endpoint_url'] === 'string' && body['endpoint_url'].length > 0
      ? body['endpoint_url']
      : typeof presetConfig['endpoint_url'] === 'string' && (presetConfig['endpoint_url'] as string).length > 0
        ? (presetConfig['endpoint_url'] as string)
        : null;
  if (endpointUrl) {
    let parsed: URL;
    try {
      parsed = new URL(endpointUrl);
    } catch {
      throw new HttpError(400, 'invalid_integration', 'endpoint_url must be a valid URL');
    }
    if (parsed.protocol !== 'https:' && !(env.ALLOW_PRIVATE_TARGETS === 'true' && parsed.protocol === 'http:')) {
      throw new HttpError(400, 'invalid_integration', 'endpoint_url must be https (http is accepted only in the local-test mode)');
    }
  }
  const authSecretName = typeof body['auth_secret_name'] === 'string' && body['auth_secret_name'].length > 0 ? body['auth_secret_name'] : null;
  if (authSecretName !== null && !SECRET_NAME_RE.test(authSecretName)) {
    throw new HttpError(400, 'invalid_integration', 'auth_secret_name must be a Worker secret NAME (uppercase) — values never enter the registry');
  }
  const missing = presetMissingRequirements(preset, { endpointUrl, authSecretName });
  const status = missing.length === 0 ? 'active' : 'unconfigured';
  const now = nowIso();
  const existing = await db
    .prepare('SELECT id FROM core_integrations WHERE organization_id = ? AND preset_key = ?')
    .bind(key.organizationId, presetKey)
    .first<{ id: string }>();
  // Config: the template's config, with the owner's field mapping
  // (CRM) merged over it when supplied.
  const config = JSON.parse(preset.config_json) as Record<string, unknown>;
  if (body['mapping'] && typeof body['mapping'] === 'object' && !Array.isArray(body['mapping'])) {
    config['mapping'] = body['mapping'];
  }
  let id: string;
  if (existing) {
    id = existing.id;
    await db
      .prepare(
        `UPDATE core_integrations SET endpoint_url = ?, auth_secret_name = ?, config_json = ?, status = ?, updated_at = ? WHERE id = ?`,
      )
      .bind(endpointUrl ?? '', authSecretName, JSON.stringify(config), status, now, id)
      .run();
  } else {
    id = newId();
    await db
      .prepare(
        `INSERT INTO core_integrations (id, organization_id, application_id, app_key, tool_name, description, parameters_json,
           endpoint_url, method, auth_secret_name, filler_phrase, async_queue_after, requires_approval, preset_key, config_json, timeout_ms, status, created_at, updated_at)
         VALUES (?, ?, NULL, '*', ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, 10000, ?, ?, ?)`,
      )
      .bind(
        id,
        key.organizationId,
        preset.tool_name,
        preset.description,
        preset.parameters_json,
        endpointUrl ?? '',
        preset.method,
        authSecretName,
        preset.preset_key === 'calendar_ics' ? 'Momencik, sprawdzam kalendarz…' : null,
        presetKey,
        JSON.stringify(config),
        status,
        now,
        now,
      )
      .run();
  }
  await appendAudit(db, {
    organizationId: key.organizationId,
    actorType: 'api_key',
    action: 'core.preset_activated',
    entityType: 'core_integration',
    entityId: id,
    metadata: { preset_key: presetKey, tool_name: preset.tool_name, status, missing },
  });
  const row = await db.prepare('SELECT * FROM core_integrations WHERE id = ?').bind(id).first<CoreIntegrationRow>();
  return { integration: row!, missing, status };
}

// ------------------------------------------------------------ ICS parsing (calendar preset)
/**
 * A small, deterministic ICS (RFC 5545) reader for the calendar
 * preset: unfolds folded lines, walks VEVENT blocks and extracts
 * UID / SUMMARY / DTSTART / DTEND / LOCATION. Handles the date
 * forms real feeds use (YYYYMMDD, YYYYMMDDTHHMMSS, ...Z, and
 * TZID-parameterised local times kept as written — no timezone
 * database is smuggled in; the value is reported with its TZID).
 * Recurrence rules are NOT expanded (named limit): an RRULE is
 * reported on the event so the reader knows it repeats.
 */
export interface IcsEvent {
  uid: string | null;
  summary: string;
  starts_at: string | null;
  ends_at: string | null;
  location: string | null;
  recurring: boolean;
}

function unfoldIcs(text: string): string[] {
  const raw = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const lines: string[] = [];
  for (const line of raw) {
    if ((line.startsWith(' ') || line.startsWith('\t')) && lines.length > 0) {
      lines[lines.length - 1] += line.slice(1);
    } else {
      lines.push(line);
    }
  }
  return lines;
}

function unescapeIcsText(value: string): string {
  return value.replace(/\\n/gi, '\n').replace(/\\,/g, ',').replace(/\\;/g, ';').replace(/\\\\/g, '\\');
}

function icsDateToIso(value: string, params: string): string | null {
  const v = value.trim();
  const dateOnly = /^(\d{4})(\d{2})(\d{2})$/.exec(v);
  if (dateOnly) return `${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}`;
  const dt = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/.exec(v);
  if (dt) {
    const base = `${dt[1]}-${dt[2]}-${dt[3]}T${dt[4]}:${dt[5]}:${dt[6]}`;
    if (dt[7] === 'Z') return `${base}Z`;
    const tzid = /TZID=([^;:]+)/.exec(params)?.[1];
    return tzid ? `${base} (${tzid})` : base;
  }
  return null;
}

export function parseIcsEvents(text: string, limit = 50): IcsEvent[] {
  const events: IcsEvent[] = [];
  let current: IcsEvent | null = null;
  for (const line of unfoldIcs(text)) {
    if (line === 'BEGIN:VEVENT') {
      current = { uid: null, summary: '', starts_at: null, ends_at: null, location: null, recurring: false };
      continue;
    }
    if (line === 'END:VEVENT') {
      if (current) events.push(current);
      current = null;
      continue;
    }
    if (!current) continue;
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const namePart = line.slice(0, colon);
    const value = line.slice(colon + 1);
    const name = namePart.split(';')[0]!.toUpperCase();
    if (name === 'UID') current.uid = value.trim();
    else if (name === 'SUMMARY') current.summary = unescapeIcsText(value).trim();
    else if (name === 'LOCATION') current.location = unescapeIcsText(value).trim();
    else if (name === 'DTSTART') current.starts_at = icsDateToIso(value, namePart);
    else if (name === 'DTEND') current.ends_at = icsDateToIso(value, namePart);
    else if (name === 'RRULE') current.recurring = true;
  }
  events.sort((a, b) => String(a.starts_at ?? '').localeCompare(String(b.starts_at ?? '')));
  return events.slice(0, limit);
}

// ------------------------------------------------------------ evidence response shaping (DOWODY presets)
/** Shape a Tavily search response into the evidence excerpt the
 * tool-call ledger stores: citations first (title + URL + score),
 * then a short content excerpt per source. The full provider
 * response is NOT stored — the ledger excerpt is capped at 2 000
 * chars by the executor, so this shaping spends that budget on
 * provenance, not on raw JSON noise. Returns null when the body
 * is not the expected JSON shape (the executor then keeps the
 * raw excerpt — shaping never invents structure). */
export function shapeTavilySearchResult(text: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const body = parsed as Record<string, unknown>;
  const results = Array.isArray(body['results']) ? body['results'] : [];
  const sources = results.slice(0, 5).map((r) => {
    const row = (r ?? {}) as Record<string, unknown>;
    return {
      title: typeof row['title'] === 'string' ? row['title'].slice(0, 160) : '',
      url: typeof row['url'] === 'string' ? row['url'] : '',
      score: typeof row['score'] === 'number' ? row['score'] : null,
      excerpt: typeof row['content'] === 'string' ? row['content'].slice(0, 220) : '',
    };
  });
  const shaped: Record<string, unknown> = {
    format: 'evidence_search',
    provider: 'tavily',
    query: typeof body['query'] === 'string' ? body['query'] : null,
    sources,
  };
  if (typeof body['answer'] === 'string' && body['answer']) shaped['answer'] = body['answer'].slice(0, 400);
  return JSON.stringify(shaped);
}

/** Shape a Firecrawl v2 scrape response into the evidence
 * excerpt: the page URL/title plus the head of the extracted
 * markdown. Returns null on an unexpected shape (see above). */
export function shapeFirecrawlScrapeResult(text: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const body = parsed as Record<string, unknown>;
  if (body['success'] === false) return null;
  const data = (body['data'] ?? {}) as Record<string, unknown>;
  const metadata = (data['metadata'] ?? {}) as Record<string, unknown>;
  const markdown = typeof data['markdown'] === 'string' ? data['markdown'] : '';
  if (!markdown) return null;
  return JSON.stringify({
    format: 'evidence_extract',
    provider: 'firecrawl',
    url: typeof metadata['sourceURL'] === 'string' ? metadata['sourceURL'] : typeof metadata['url'] === 'string' ? metadata['url'] : null,
    title: typeof metadata['title'] === 'string' ? metadata['title'].slice(0, 160) : null,
    markdown_excerpt: markdown.slice(0, 1400),
  });
}

// ------------------------------------------------------------ CRM field mapping
/** Apply a preset's field mapping (config.mapping: our key ->
 * the CRM's key) to call parameters. Unmapped keys pass through
 * unchanged; the stored tool-call row always keeps the ORIGINAL
 * parameters — the mapping exists only on the wire. */
export function applyFieldMapping(params: Record<string, unknown>, mapping: unknown): Record<string, unknown> {
  if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) return params;
  const map = mapping as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params)) {
    const target = typeof map[k] === 'string' ? (map[k] as string) : k;
    out[target] = v;
  }
  return out;
}
