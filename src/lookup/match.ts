import type { Candidate, LookupKind } from './kinds.js';

export type MatchKind = 'exact' | 'contains' | 'partial' | 'none';

/** One output row of `hgi lookup`. Key order is fixed so CSV and table columns stay stable. */
export interface LookupRow {
  kind: LookupKind;
  query: string;
  name: string | null;
  id: string | number | null;
  parent: string | number | null;
  score: number;
  match: MatchKind;
  path?: string;
  ambiguous?: true;
}

/** A candidate as the run collected it: `viaFallback` when it came from a per-word call. */
export interface Pooled extends Candidate {
  viaFallback: boolean;
}

export const MAX_FALLBACK_CALLS = 3;
const MIN_FALLBACK_WORD = 3;

/** Trimmed, whitespace collapsed, lowercased: the form names are compared in. */
export function normaliseName(s: string): string {
  return s.trim().replace(/\s+/g, ' ').toLowerCase();
}

export function tokens(s: string): Set<string> {
  return new Set((s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) as string[]);
}

/** Jaccard similarity of the word-token sets, rounded to 2 decimals. An empty union scores 0. */
export function jaccard(a: string, b: string): number {
  const ta = tokens(a);
  const tb = tokens(b);
  let both = 0;
  for (const t of ta) if (tb.has(t)) both += 1;
  const union = ta.size + tb.size - both;
  if (union === 0) return 0;
  return Math.round((both / union) * 100) / 100;
}

/**
 * The per-word fallback for a multi-word name: words of 3+ characters, each once (case-insensitive), longest
 * first, at most 3.
 */
export function fallbackWords(name: string): string[] {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length < 2) return [];
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const w of words) {
    const key = w.toLowerCase();
    if (w.length < MIN_FALLBACK_WORD || seen.has(key)) continue;
    seen.add(key);
    unique.push(w);
  }
  return unique
    .map((w, i) => ({ w, i }))
    .sort((a, b) => b.w.length - a.w.length || a.i - b.i)
    .slice(0, MAX_FALLBACK_CALLS)
    .map((x) => x.w);
}

export function scoreCandidate(query: string, name: string, viaFallback: boolean): { score: number; match: MatchKind } {
  const q = normaliseName(query);
  const n = normaliseName(name);
  if (q === n) return { score: 1, match: 'exact' };
  const score = jaccard(query, name);
  if (!viaFallback && n.includes(q)) return { score, match: 'contains' };
  return { score, match: 'partial' };
}

export function noneRow(kind: LookupKind, query: string): LookupRow {
  return { kind, query, name: null, id: null, parent: null, score: 0, match: 'none' };
}

/**
 * Ranks one name's pooled candidates: deduplicated by id (first wins), scored, sorted exact first, then by score
 * descending, then name. A name with more than one exact match marks each exact row `ambiguous`. Every exact row is kept (never cut
 * by `limit`, so none is picked silently); `exact` keeps only those, otherwise the top `limit` (or more exact rows).
 * No candidate: one `none` row.
 */
export function rank(kind: LookupKind, query: string, pooled: Pooled[], opts: { limit: number; exact: boolean }): LookupRow[] {
  const seen = new Set<string>();
  const rows: Array<LookupRow & { order: number }> = [];
  pooled.forEach((c, order) => {
    const key = JSON.stringify(c.id);
    if (seen.has(key)) return;
    seen.add(key);
    const { score, match } = scoreCandidate(query, c.name, c.viaFallback);
    const row: LookupRow & { order: number } = { kind, query, name: c.name, id: c.id, parent: c.parent, score, match, order };
    if (c.path !== undefined) row.path = c.path;
    rows.push(row);
  });
  // Exact rows first (a reordering of the same words also scores 1), then score, name and server order.
  const exactFirst = (r: LookupRow) => (r.match === 'exact' ? 0 : 1);
  rows.sort((a, b) => exactFirst(a) - exactFirst(b) || b.score - a.score || (a.name ?? '').localeCompare(b.name ?? '') || a.order - b.order);
  const exactCount = rows.filter((r) => r.match === 'exact').length;
  if (exactCount > 1) for (const r of rows) if (r.match === 'exact') r.ambiguous = true;
  // Every exact row is kept even past `limit`, so none is picked silently.
  const kept = opts.exact ? rows.filter((r) => r.match === 'exact') : rows.slice(0, Math.max(opts.limit, exactCount));
  if (kept.length === 0) return [noneRow(kind, query)];
  return kept.map(({ order: _order, ...r }) => r);
}
