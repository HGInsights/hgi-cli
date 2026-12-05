/**
 * The lookup kind table: the one place hgi names catalogue tools (a documented exception to "no hard-coded tool
 * names", see CONTRIBUTING.md and docs/compatibility.md). Every `hgi lookup` run checks each tool it uses against
 * a fresh tool list; a tool that is missing or not read-only fails the kind with exit 2 and nothing sent.
 */
import { isRecord } from '../mcp/schema-shape.js';
import { redact } from '../redact.js';

export const LOOKUP_KINDS = ['intent-topics', 'categories', 'vendors', 'products', 'industries', 'naics', 'sic'] as const;
export type LookupKind = (typeof LOOKUP_KINDS)[number];

export interface Candidate {
  name: string;
  id: string | number;
  parent: string | number | null;
  path?: string;
}

export interface KindSpec {
  kind: LookupKind;
  tool: string;
  /** The tool input for one name (the whole name or one fallback word). */
  input(name: string): Record<string, unknown>;
  /** The candidates in a response, or null when it has no rows array to read. */
  normalise(value: unknown): Candidate[] | null;
  /** The filter inputs these ids feed. */
  filterFields: string[];
  note: string;
}

/** Every catalogue call asks for this many rows: the cap most of these tools accept. */
export const REQUEST_LIMIT = 50;
/** At most this many candidates are kept from one response, whatever the server sends. */
export const MAX_CANDIDATES = 200;
const MAX_NAME = 1000;
const MAX_ID = 200;
const MAX_PATH = 2000;

function idOf(v: unknown): string | number | null {
  if (typeof v === 'string') return v.length > 0 && v.length <= MAX_ID ? redact(v) : null;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  return null;
}

function nameOf(v: unknown): string | null {
  return typeof v === 'string' && v.trim().length > 0 && v.length <= MAX_NAME ? redact(v) : null;
}

function parentOf(v: unknown): string | number | null {
  if (typeof v === 'string') return v.length > 0 && v.length <= MAX_NAME ? redact(v) : null;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  return null;
}

function pathOf(v: unknown): string | undefined {
  if (!Array.isArray(v) || v.length === 0 || v.length > 50 || !v.every((s) => typeof s === 'string')) return undefined;
  const joined = (v as string[]).join(' > ');
  return joined.length <= MAX_PATH ? redact(joined) : undefined;
}

/** Builds one candidate, or null when the row has no usable name or id. */
export function candidate(name: unknown, id: unknown, parent: unknown, path?: unknown): Candidate | null {
  const n = nameOf(name);
  const i = idOf(id);
  if (n === null || i === null) return null;
  const c: Candidate = { name: n, id: i, parent: parentOf(parent) };
  const p = path === undefined ? undefined : pathOf(path);
  if (p !== undefined) c.path = p;
  return c;
}

/** Valid candidates from rows, each id once, at most MAX_CANDIDATES. */
function collect(rows: unknown[], pick: (row: Record<string, unknown>) => Candidate | null): Candidate[] {
  const out: Candidate[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (out.length >= MAX_CANDIDATES) break;
    if (!isRecord(row)) continue;
    const c = pick(row);
    if (!c) continue;
    const key = JSON.stringify(c.id);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c);
  }
  return out;
}

function arrayAt(value: unknown, key: string): unknown[] | null {
  if (!isRecord(value)) return null;
  const rows = value[key];
  return Array.isArray(rows) ? rows : null;
}

/** `list_intent_topics` has been seen answering with a bare list as well as `{data: [...]}`. */
function intentRows(value: unknown): unknown[] | null {
  if (Array.isArray(value)) return value;
  return arrayAt(value, 'data');
}

function taxonomy(kind: 'industries' | 'naics' | 'sic', taxonomyName: 'industry' | 'naics' | 'sic', pick: (row: Record<string, unknown>) => Candidate | null, filterFields: string[], note: string): KindSpec {
  return {
    kind,
    tool: 'search_industries_naics_sic',
    input: (name) => ({ q: name, taxonomy: taxonomyName, limit: REQUEST_LIMIT }),
    normalise: (value) => {
      const rows = arrayAt(value, 'results');
      return rows === null ? null : collect(rows, pick);
    },
    filterFields,
    note,
  };
}

const sub = (row: Record<string, unknown>, key: string): Record<string, unknown> => {
  const v = row[key];
  return isRecord(v) ? v : {};
};

export const KINDS: readonly KindSpec[] = [
  {
    kind: 'intent-topics',
    tool: 'list_intent_topics',
    input: (name) => ({ name, limit: REQUEST_LIMIT }),
    normalise: (value) => {
      const rows = intentRows(value);
      return rows === null ? null : collect(rows, (r) => candidate(r.name, r.id, r.category));
    },
    filterFields: ['topic_ids', 'intent.topics.ids'],
    note: 'intent topic ids, e.g. for company_intent and search_companies intent filters',
  },
  {
    kind: 'categories',
    tool: 'get_product_category',
    input: (name) => ({ categoryName: name, limit: REQUEST_LIMIT }),
    normalise: (value) => {
      const rows = arrayAt(value, 'categories');
      return rows === null ? null : collect(rows, (r) => candidate(r.category_name, r.category_id, r.category_parent_id, r.category_name_tree));
    },
    filterFields: ['category_ids', 'category_names', 'product_category_ids', 'installs.product_categories.ids', 'spend.categories.ids'],
    note: 'product category ids and names; also the ids spend filters take (company_spend category_ids)',
  },
  {
    kind: 'vendors',
    tool: 'get_vendor_information',
    input: (name) => ({ vendor_name: name, limit: REQUEST_LIMIT }),
    normalise: (value) => {
      const rows = arrayAt(value, 'vendors');
      return rows === null ? null : collect(rows, (r) => candidate(r.vendor_name, r.vendor_id, r.vendor_parent_id));
    },
    filterFields: ['vendor_ids', 'vendor_id'],
    note: 'vendor ids, e.g. for company_technographic and company_intent',
  },
  {
    kind: 'products',
    tool: 'product_search_and_enrich',
    // Search only: action "enrich" bills per product and is never sent.
    input: (name) => ({ action: 'search', filters: { product_name: name }, limit: REQUEST_LIMIT }),
    normalise: (value) => {
      const rows = arrayAt(value, 'products');
      return rows === null ? null : collect(rows, (r) => candidate(r.product_name, r.product_id, r.vendor_name));
    },
    filterFields: ['product_ids', 'product_id', 'installs.products.ids'],
    note: 'product ids (search only, never the billed enrich action)',
  },
  taxonomy(
    'industries',
    'industry',
    (r) => {
      const i = sub(r, 'industry');
      return candidate(i.industry_name, i.industry_id, null);
    },
    ['industry_ids', 'firmographics.industries.ids'],
    'HG industry ids',
  ),
  taxonomy(
    'naics',
    'naics',
    (r) => {
      const n = sub(r, 'naics');
      return candidate(n.naics_name, n.naics_code, n.naics_top_parent_code);
    },
    ['naics_codes'],
    'NAICS codes',
  ),
  taxonomy(
    'sic',
    'sic',
    (r) => {
      const s = sub(r, 'sic');
      return candidate(s.sic_name, s.sic_code, null);
    },
    ['sic_codes'],
    'SIC codes',
  ),
];

export function kindSpec(kind: string): KindSpec | undefined {
  return KINDS.find((k) => k.kind === kind);
}

/**
 * Filter field (or dotted path suffix) → the kind whose ids it takes, for the hint on a failed call. Matched
 * against the tail of the failing path, array indexes ignored (see src/lookup/hint.ts).
 */
export const FIELD_KINDS: ReadonlyArray<readonly [string, LookupKind]> = [
  ['category_ids', 'categories'],
  ['category_names', 'categories'],
  ['product_category_ids', 'categories'],
  ['product_categories.ids', 'categories'],
  ['categories.ids', 'categories'],
  ['category_id', 'categories'],
  ['topic_ids', 'intent-topics'],
  ['topics.ids', 'intent-topics'],
  ['vendor_ids', 'vendors'],
  ['vendor_id', 'vendors'],
  ['product_ids', 'products'],
  ['product_id', 'products'],
  ['products.ids', 'products'],
  ['industry_ids', 'industries'],
  ['industries.ids', 'industries'],
  ['naics_codes', 'naics'],
  ['naics_codes.codes', 'naics'],
  ['naics_codes.ids', 'naics'],
  ['sic_codes', 'sic'],
  ['sic_codes.codes', 'sic'],
  ['sic_codes.ids', 'sic'],
];
