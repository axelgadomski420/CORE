import { useCallback, useEffect, useState } from 'react';
import type { Locale } from '@radar/i18n';
import { Button, Card, EmptyState, ErrorState, SearchField, Skeleton } from '@radar/ui';
import { api, type EntityDto } from '../api.js';

/**
 * RADAR KNOWLEDGE (Stage 5): entities and relations extracted from
 * registry results, each with provenance. Search is full-text + trigram
 * — there are NO embeddings in this stage (no embedding model is
 * configured); pgvector stays reserved, and the UI says so.
 */
export function KnowledgePage(props: { locale: Locale }) {
  const pl = props.locale === 'pl';
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<EntityDto[] | null>(null);
  const [detail, setDetail] = useState<EntityDto | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (q: string) => {
    try {
      const res = await api<{ items: EntityDto[] }>(`/v1/knowledge/entities?limit=50${q ? `&q=${encodeURIComponent(q)}` : ''}`);
      setItems(res.items);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void load('');
  }, [load]);

  async function open(id: string) {
    try {
      setDetail(await api<EntityDto>(`/v1/knowledge/entities/${id}`));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <div style={{ display: 'grid', gap: 20 }}>
      <Card>
        <h1 style={{ marginTop: 0, fontSize: 20 }}>RADAR KNOWLEDGE</h1>
        <p style={{ color: 'var(--radar-muted)', fontSize: 13 }}>
          {pl
            ? 'Encje i relacje z wyników rejestrowych (firma → adres, dokument → firma), każda z provenance (provider, URL, data pobrania). Wyszukiwanie: full-text + trigram (pg_trgm). Embeddingów NIE ma w tym etapie — brak skonfigurowanego modelu embeddingowego; pgvector zostaje na przyszłość.'
            : 'Entities and relations from registry results (company → address, document → company), each with provenance (provider, URL, fetch date). Search: full-text + trigram (pg_trgm). There are NO embeddings in this stage — no embedding model is configured; pgvector stays reserved.'}
        </p>
        <SearchField
          value={query}
          onChange={setQuery}
          onSubmit={() => void load(query.trim())}
          placeholder={pl ? 'Szukaj encji (nazwa, NIP, KRS)…' : 'Search entities (name, NIP, KRS)…'}
          submitLabel={pl ? 'Szukaj' : 'Search'}
        />
        {error ? <ErrorState title={pl ? 'Błąd' : 'Error'} body={error} retry={() => void load(query.trim())} /> : null}
      </Card>

      <div style={{ display: 'grid', gap: 20, gridTemplateColumns: 'repeat(auto-fit,minmax(300px,1fr))' }}>
        <Card>
          <h2 style={{ marginTop: 0, fontSize: 16 }}>{pl ? 'Encje' : 'Entities'}</h2>
          {items === null ? (
            <Skeleton lines={4} />
          ) : items.length === 0 ? (
            <EmptyState title={pl ? 'Brak encji — wykonaj wyszukiwanie rejestrowe, aby zbudować graf.' : 'No entities — run a registry search to build the graph.'} />
          ) : (
            <ul style={{ margin: 0, paddingLeft: 0, listStyle: 'none', display: 'grid', gap: 8 }}>
              {items.map((e) => (
                <li key={e.id}>
                  <Button variant="secondary" onClick={() => void open(e.id)}>
                    {e.type}: {e.name}
                  </Button>
                  <div style={{ fontSize: 12, color: 'var(--radar-muted)' }}>
                    {Object.entries(e.identifiers)
                      .filter(([, v]) => v)
                      .map(([k, v]) => `${k.toUpperCase()} ${String(v)}`)
                      .join(' · ')}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card>
          <h2 style={{ marginTop: 0, fontSize: 16 }}>{pl ? 'Szczegóły encji' : 'Entity detail'}</h2>
          {!detail ? (
            <EmptyState title={pl ? 'Wybierz encję' : 'Select an entity'} />
          ) : (
            <div style={{ fontSize: 13, display: 'grid', gap: 8 }}>
              <div style={{ fontWeight: 600 }}>
                {detail.type}: {detail.name}
              </div>
              <pre style={{ whiteSpace: 'pre-wrap', margin: 0, fontSize: 12 }}>{JSON.stringify(detail.attributes, null, 2).slice(0, 1500)}</pre>
              <div style={{ color: 'var(--radar-muted)' }}>
                {pl ? 'Provenance' : 'Provenance'}: {detail.provenance.provider ?? '—'} · {detail.provenance.url ?? ''} ·{' '}
                {detail.provenance.fetched_at?.slice(0, 16).replace('T', ' ') ?? ''}
              </div>
              {detail.relations?.length ? (
                <ul style={{ margin: 0, paddingLeft: 18 }}>
                  {detail.relations.map((r) => (
                    <li key={r.id}>
                      {r.from_name} —{r.type}→ {r.to_name}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}
