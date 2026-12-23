import { newId, nowIso } from './db.js';

/**
 * CF-29 (0.59.0): uprawnienia aplikacji ekosystemu — mechanizm,
 * którym CORE dzieli się z aplikacjami statusem płatnych
 * poziomów konta ekosystemu (tabela app_entitlements, migracja
 * 0044). Pierwszy konsument: LENS PRO (49 zł brutto/mies., bez
 * reklam — decyzja właściciela 2026-12-23 02:17).
 *
 * Zasady:
 *  - wiersz powstaje WYŁĄCZNIE po zweryfikowanym webhooku Stripe
 *    (src/stripe.ts, rodzaj zakupu 'lens'); nie ma endpointu,
 *    który włączałby uprawnienie bezpośrednio — jak przy agencie
 *    i pakiecie minut, aktywacja bez płatności jest niemożliwa;
 *  - uprawnienie należy do ORGANIZACJI konta ekosystemu (konto
 *    ma jedną organizację; webhook zna tylko organization_id
 *    z metadanych sesji Stripe);
 *  - odczyt: właściciel konta widzi swoje uprawnienia przez
 *    /v1/ecosystem/me i /v1/ecosystem/entitlements; LENS czyta
 *    status PRO tym samym kanałem konta CORE (jego widok PRO
 *    prowadzi do konta CORE, dopóki nie dostanie własnego
 *    odczytu — kontrakt tego API jest na to gotowy).
 */

export interface AppEntitlementRow {
  id: string;
  organization_id: string;
  app_key: string;
  status: string;
  source: string;
  ref: string | null;
  created_at: string;
  updated_at: string;
}

export function appEntitlementDto(row: AppEntitlementRow): Record<string, unknown> {
  return {
    app_key: row.app_key,
    status: row.status,
    source: row.source,
    ref: row.ref,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/**
 * Aktywacja uprawnienia po opłaconym checkoutcie. Idempotentna:
 * ponowne zdarzenie dla tej samej organizacji i aplikacji
 * aktualizuje istniejący wiersz (odnowienie), nie tworzy kopii.
 */
export async function activateAppEntitlement(
  db: D1Database,
  organizationId: string,
  appKey: string,
  opts: { source: string; ref?: string | null },
): Promise<AppEntitlementRow> {
  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO app_entitlements (id, organization_id, app_key, status, source, ref, created_at, updated_at)
       VALUES (?, ?, ?, 'active', ?, ?, ?, ?)
       ON CONFLICT (organization_id, app_key)
       DO UPDATE SET status = 'active', source = excluded.source, ref = excluded.ref, updated_at = excluded.updated_at`,
    )
    .bind(newId(), organizationId, appKey, opts.source, opts.ref ?? null, now, now)
    .run();
  const row = await db
    .prepare('SELECT * FROM app_entitlements WHERE organization_id = ? AND app_key = ?')
    .bind(organizationId, appKey)
    .first<AppEntitlementRow>();
  if (!row) throw new Error(`app entitlement activation failed for ${organizationId}/${appKey}`);
  return row;
}

export async function listAppEntitlements(db: D1Database, organizationId: string): Promise<AppEntitlementRow[]> {
  const { results } = await db
    .prepare('SELECT * FROM app_entitlements WHERE organization_id = ? ORDER BY app_key ASC')
    .bind(organizationId)
    .all<AppEntitlementRow>();
  return results ?? [];
}

export async function getAppEntitlement(
  db: D1Database,
  organizationId: string,
  appKey: string,
): Promise<AppEntitlementRow | null> {
  return db
    .prepare('SELECT * FROM app_entitlements WHERE organization_id = ? AND app_key = ?')
    .bind(organizationId, appKey)
    .first<AppEntitlementRow>();
}
