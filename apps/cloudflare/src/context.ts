import { newId, nowIso } from './db.js';
import { listFacts } from './people.js';

/**
 * CF-18 CONTEXT — the context engine (owner directive
 * 2026-12-15). Before every chat turn the callers (CoreBrainDO
 * and the HTTP session path in src/core.ts) assemble ONE context
 * pack from the freshest state and place it right after the core
 * system prompt:
 *
 *   L1 the latest DREAMS morning brief (the day's map),
 *   L2 the LEARN deltas of the last 24 hours (what changed
 *      after the brief — CORE learns hourly, not nightly),
 *   L3 retrieval for THIS question: people named in it (their
 *      non-sensitive facts, with provenance), matching findings
 *      and brain memories, open missions,
 *   L4 live numbers, computed at answer time by the caller and
 *      passed in (agents, minutes) plus fresh counts from the
 *      database (pending approvals, active missions) — never
 *      copied from the brief.
 *
 * Rules that keep the pack honest:
 *  - hard budget (~1600 estimated tokens); sections are cut
 *    whole, lowest priority first — a truncated pack never
 *    half-quotes a fact;
 *  - every item carries a source tag ([osoba: …], [ustalenie: …],
 *    [na żywo: …]) so the model states provenance instead of
 *    guessing;
 *  - sensitive people facts NEVER enter the pack (the pack goes
 *    to external chat models on the 'public' data class);
 *  - empty sections are omitted — the pack contains no filler,
 *    and the closing instruction tells the model to say it does
 *    not know when the pack has no answer.
 * Assembly failure must never block a turn: callers catch and
 * continue with no pack (availability), while a pack itself can
 * never invent content (it only renders rows that exist).
 */

export const CONTEXT_PACK_TOKEN_BUDGET = 1600;

const STOPWORDS = new Set([
  'czy', 'jak', 'jaki', 'jaka', 'jakie', 'kiedy', 'gdzie', 'dlaczego', 'proszę', 'prosze', 'powiedz', 'powiedz', 'mi', 'się', 'sie',
  'jest', 'są', 'był', 'była', 'było', 'mam', 'masz', 'mamy', 'tego', 'tej', 'ten', 'nie', 'tak', 'ale', 'lub', 'oraz', 'dla',
  'the', 'and', 'for', 'what', 'when', 'does', 'did', 'you', 'about', 'with', 'this', 'that', 'have', 'has',
]);

export function questionKeywords(userText: string): string[] {
  const words = userText
    .toLowerCase()
    .split(/[^a-ząćęłńóśźż0-9]+/i)
    .map((w) => w.trim())
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w));
  return [...new Set(words)].slice(0, 12);
}

export interface ContextPackItem {
  kind: 'brief' | 'learn_delta' | 'person' | 'finding' | 'memory' | 'mission' | 'live';
  ref: string;
  source: string;
}

export interface ContextPack {
  text: string;
  items: ContextPackItem[];
  estTokens: number;
}

interface Section {
  priority: number;
  lines: string[];
  items: ContextPackItem[];
}

const estimateTokens = (text: string): number => Math.ceil(text.length / 4);

export async function assembleContextPack(
  db: D1Database,
  input: {
    organizationId: string;
    userText: string;
    sessionId?: string | null;
    runId?: string | null;
    live?: { agentsActive: number; minutesLimitTotal: number; minutesUsedTotal: number } | null;
  },
): Promise<ContextPack> {
  const orgId = input.organizationId;
  const keywords = questionKeywords(input.userText);
  const sections: Section[] = [];

  // ---- L4 live counts (fresh from the database at answer time)
  const approvals = await db
    .prepare("SELECT COUNT(*) AS n FROM pending_approvals WHERE organization_id = ? AND status = 'pending'")
    .bind(orgId)
    .first<{ n: number }>()
    .catch(() => null);
  const missionsActive = await db
    .prepare("SELECT COUNT(*) AS n FROM missions WHERE organization_id = ? AND status IN ('queued','running','waiting_approval','blocked')")
    .bind(orgId)
    .first<{ n: number }>()
    .catch(() => null);
  const liveLines: string[] = [];
  if (input.live) {
    liveLines.push(
      `Agenci aktywni: ${input.live.agentsActive}; minuty: zużyte ${input.live.minutesUsedTotal} z ${input.live.minutesLimitTotal} (zostało ${Math.max(0, input.live.minutesLimitTotal - input.live.minutesUsedTotal)}).`,
    );
  }
  liveLines.push(`Oczekujące akceptacje: ${approvals?.n ?? 0}; aktywne misje: ${missionsActive?.n ?? 0}.`);
  sections.push({
    priority: 0,
    lines: [`[na żywo: liczniki CORE] ${liveLines.join(' ')}`],
    items: [{ kind: 'live', ref: 'counters', source: 'live' }],
  });

  // ---- L3 people named in the question
  if (keywords.length > 0) {
    const { results: persons } = await db
      .prepare("SELECT id, display_name FROM persons WHERE organization_id = ? AND status = 'active' ORDER BY updated_at DESC LIMIT 50")
      .bind(orgId)
      .all<{ id: string; display_name: string }>()
      .catch(() => ({ results: [] as { id: string; display_name: string }[] }));
    const lowerText = input.userText.toLowerCase();
    const matched = persons
      .filter((p) => p.display_name.toLowerCase().split(/\s+/).some((part) => part.length >= 3 && lowerText.includes(part)))
      .slice(0, 2);
    for (const person of matched) {
      const facts = await listFacts(db, orgId, person.id, { status: 'active' }).catch(() => []);
      const standard = facts.filter((f) => f.sensitivity !== 'sensitive').slice(0, 8);
      if (standard.length === 0) continue;
      const lines = standard.map((f) => {
        let value: unknown;
        try {
          value = JSON.parse(f.value_json);
        } catch {
          value = f.value_json;
        }
        return `- ${f.category}.${f.predicate} = ${typeof value === 'string' ? value : JSON.stringify(value)} (pewność ${f.confidence}, źródło: ${f.source_kind})`;
      });
      sections.push({
        priority: 1,
        lines: [`[osoba: ${person.display_name}] Znane fakty:`, ...lines],
        items: [{ kind: 'person', ref: person.id, source: `person:${person.display_name}` }],
      });
    }
  }

  // ---- L2 LEARN deltas (last 24 h, newest first)
  const since = new Date(Date.now() - 24 * 3600_000).toISOString();
  const { results: cycles } = await db
    .prepare("SELECT hour_key, delta_json FROM learn_cycles WHERE organization_id = ? AND status = 'completed' AND started_at >= ? ORDER BY hour_key DESC LIMIT 24")
    .bind(orgId, since)
    .all<{ hour_key: string; delta_json: string }>()
    .catch(() => ({ results: [] as { hour_key: string; delta_json: string }[] }));
  const deltaLines: string[] = [];
  const deltaItems: ContextPackItem[] = [];
  const deltaFindingIds = new Set<string>();
  for (const cycle of cycles) {
    if (deltaLines.length >= 8) break;
    try {
      const delta = JSON.parse(cycle.delta_json) as { findings?: { id?: string; kind: string; title: string }[]; facts_applied?: number; facts_proposed?: number };
      for (const f of delta.findings ?? []) {
        if (deltaLines.length >= 8) break;
        if (!f.title) continue;
        if (f.id) deltaFindingIds.add(f.id);
        deltaLines.push(`- [ustalenie: ${f.kind}, ${cycle.hour_key}] ${f.title}`);
        deltaItems.push({ kind: 'learn_delta', ref: cycle.hour_key, source: `learn:${cycle.hour_key}` });
      }
    } catch {
      /* a malformed delta contributes nothing, never a guess */
    }
  }
  if (deltaLines.length > 0) {
    sections.push({ priority: 2, lines: ['Zmiany z ostatnich godzin (cykl uczenia):', ...deltaLines], items: deltaItems });
  }

  // ---- L3 findings + memories matching the question
  if (keywords.length > 0) {
    const like = (column: string): string => keywords.map(() => `${column} LIKE ?`).join(' OR ');
    const likeBinds = keywords.map((k) => `%${k}%`);
    const { results: findingsRaw } = await db
      .prepare(`SELECT id, kind, title, created_at FROM findings WHERE org_id = ? AND (${like('title')}) ORDER BY created_at DESC LIMIT 5`)
      .bind(orgId, ...likeBinds)
      .all<{ id: string; kind: string; title: string; created_at: string }>()
      .catch(() => ({ results: [] as { id: string; kind: string; title: string; created_at: string }[] }));
    // A finding already rendered from the learn delta is not
    // rendered twice — the pack spends its budget once per fact.
    const findings = findingsRaw.filter((f) => !deltaFindingIds.has(f.id));
    if (findings.length > 0) {
      sections.push({
        priority: 3,
        lines: findings.map((f) => `- [ustalenie: ${f.kind}, ${f.created_at.slice(0, 10)}] ${f.title}`),
        items: findings.map((f) => ({ kind: 'finding' as const, ref: f.id, source: `finding:${f.id}` })),
      });
    }
    const { results: memories } = await db
      .prepare(`SELECT id, subject_key, content_json FROM brain_memories WHERE organization_id = ? AND status = 'active' AND (${like('subject_key')}) ORDER BY updated_at DESC LIMIT 4`)
      .bind(orgId, ...likeBinds)
      .all<{ id: string; subject_key: string; content_json: string }>()
      .catch(() => ({ results: [] as { id: string; subject_key: string; content_json: string }[] }));
    if (memories.length > 0) {
      sections.push({
        priority: 3,
        lines: memories.map((m) => {
          let content = m.content_json;
          try {
            const parsed = JSON.parse(m.content_json) as Record<string, unknown>;
            content = typeof parsed['text'] === 'string' ? (parsed['text'] as string) : JSON.stringify(parsed).slice(0, 200);
          } catch {
            content = m.content_json.slice(0, 200);
          }
          return `- [pamięć: ${m.subject_key}] ${content}`;
        }),
        items: memories.map((m) => ({ kind: 'memory' as const, ref: m.id, source: `memory:${m.subject_key}` })),
      });
    }
    const { results: missions } = await db
      .prepare("SELECT id, title, status FROM missions WHERE organization_id = ? AND status IN ('queued','running','waiting_approval','blocked') ORDER BY updated_at DESC LIMIT 5")
      .bind(orgId)
      .all<{ id: string; title: string; status: string }>()
      .catch(() => ({ results: [] as { id: string; title: string; status: string }[] }));
    if (missions.length > 0) {
      sections.push({
        priority: 4,
        lines: missions.map((m) => `- [misja: ${m.status}] ${m.title || m.id}`),
        items: missions.map((m) => ({ kind: 'mission' as const, ref: m.id, source: `mission:${m.id}` })),
      });
    }
  }

  // ---- L1 the morning brief (the day's map, lowest priority)
  const orgBrief = await db
    .prepare('SELECT brief_date, body_json FROM morning_briefs WHERE organization_id = ? ORDER BY brief_date DESC, created_at DESC LIMIT 1')
    .bind(orgId)
    .first<{ brief_date: string; body_json: string }>()
    .catch(() => null);
  if (orgBrief) {
    try {
      const body = JSON.parse(orgBrief.body_json) as Record<string, unknown>;
      const headline = typeof body['headline'] === 'string' ? (body['headline'] as string) : typeof body['summary'] === 'string' ? (body['summary'] as string) : '';
      const lines: string[] = [];
      if (headline) lines.push(headline);
      for (const value of Object.values(body)) {
        if (Array.isArray(value)) {
          for (const entry of value.slice(0, 3)) {
            if (typeof entry === 'string') lines.push(`- ${entry}`);
          }
        }
      }
      if (lines.length > 0) {
        sections.push({
          priority: 5,
          lines: [`[brief: ${orgBrief.brief_date}]`, ...lines.slice(0, 6)],
          items: [{ kind: 'brief', ref: orgBrief.brief_date, source: `brief:${orgBrief.brief_date}` }],
        });
      }
    } catch {
      /* an unreadable brief contributes nothing */
    }
  }

  // ---- assemble under the budget, highest priority first
  sections.sort((a, b) => a.priority - b.priority);
  const header = `PAKIET KONTEKSTU (stan na ${nowIso()} — brief, delty cyklu uczenia, dane pod to pytanie i liczby na żywo):`;
  const footer =
    'Zasada pakietu: odpowiadaj w oparciu o powyższe dane i ich źródła. Gdy potrzebnej informacji nie ma w pakiecie, powiedz wprost, że jej nie masz — nie wymyślaj.';
  let used = estimateTokens(header) + estimateTokens(footer);
  const keptLines: string[] = [header];
  const keptItems: ContextPackItem[] = [];
  for (const section of sections) {
    const cost = estimateTokens(section.lines.join('\n'));
    if (used + cost > CONTEXT_PACK_TOKEN_BUDGET && keptItems.length > 0) continue;
    used += cost;
    keptLines.push(...section.lines);
    keptItems.push(...section.items);
  }
  keptLines.push(footer);
  const text = keptLines.join('\n');
  const pack: ContextPack = { text, items: keptItems, estTokens: estimateTokens(text) };

  if (input.runId) {
    await db
      .prepare('INSERT INTO context_pack_log (id, organization_id, session_id, run_id, items_json, est_tokens, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(newId(), orgId, input.sessionId ?? null, input.runId, JSON.stringify(keptItems), pack.estTokens, nowIso())
      .run()
      .catch(() => undefined);
  }
  return pack;
}
