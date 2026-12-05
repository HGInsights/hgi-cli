import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HgiError } from '../../src/errors.js';
import { canonicalJson, LOOKUP_CACHE_TTL_MS, lookupCacheDir, lookupCacheFile, readLookupCache, writeLookupCache } from '../../src/lookup/cache.js';
import { lookupKindForPath, lookupKindInMessage, pointerSegments, withLookupHint } from '../../src/lookup/hint.js';
import { kindSpec, KINDS, LOOKUP_KINDS, MAX_CANDIDATES, type Candidate, type LookupKind } from '../../src/lookup/kinds.js';
import { fallbackWords, jaccard, rank, scoreCandidate, type Pooled } from '../../src/lookup/match.js';
import { assertValidInput } from '../../src/mcp/validate.js';
import { clearSecrets, registerSecret } from '../../src/redact.js';
import { parseLimit, parseNameLines } from '../../src/commands/lookup.js';

const spec = (kind: LookupKind) => kindSpec(kind) as NonNullable<ReturnType<typeof kindSpec>>;
const pool = (cands: Array<Partial<Candidate> & { name: string; id: string | number }>, viaFallback = false): Pooled[] =>
  cands.map((c) => ({ parent: null, ...c, viaFallback }));

describe('matching', () => {
  it('equal after trimming, collapsing spaces and case scores 1 exact', () => {
    expect(scoreCandidate('  Hybrid   CLOUD ', 'hybrid cloud', false)).toEqual({ score: 1, match: 'exact' });
  });

  it('a query inside the name is contains with its Jaccard score', () => {
    expect(scoreCandidate('hybrid cloud', 'Hybrid Cloud Storage', false)).toEqual({ score: 0.67, match: 'contains' });
  });

  it('a fallback row is partial even when it contains the whole query', () => {
    expect(scoreCandidate('hybrid cloud', 'Hybrid Cloud Platform', true)).toEqual({ score: 0.67, match: 'partial' });
  });

  it('a whole-name row without the query in it is partial', () => {
    expect(scoreCandidate('data backup', 'Backup and Recovery', false).match).toBe('partial');
  });

  it('Jaccard of an empty union is 0, never NaN', () => {
    expect(jaccard('!!!', '???')).toBe(0);
    expect(scoreCandidate('!!!', '???', false).score).toBe(0);
  });

  it('fallback words: multi-word names only, 3+ characters, each once, longest first, at most 3', () => {
    expect(fallbackWords('backup')).toEqual([]);
    expect(fallbackWords('a of data backup')).toEqual(['backup', 'data']);
    expect(fallbackWords('cloud Cloud security posture management of')).toEqual(['management', 'security', 'posture']);
  });

  it('rank: dedupes by id, sorts by score then name, keeps the top limit', () => {
    const rows = rank('categories', 'crm', pool([
      { name: 'CRM Analytics', id: 'B' },
      { name: 'CRM', id: 'A' },
      { name: 'CRM', id: 'A' },
      { name: 'Social CRM Tools', id: 'C' },
    ]), { limit: 2, exact: false });
    expect(rows.map((r) => r.id)).toEqual(['A', 'B']);
    expect(rows[0]).toEqual({ kind: 'categories', query: 'crm', name: 'CRM', id: 'A', parent: null, score: 1, match: 'exact' });
  });

  it('rank: no candidate gives one none row', () => {
    expect(rank('vendors', 'zzz', [], { limit: 5, exact: false })).toEqual([
      { kind: 'vendors', query: 'zzz', name: null, id: null, parent: null, score: 0, match: 'none' },
    ]);
  });

  it('--exact keeps only exact rows; none when there is none; every exact row past --limit, marked ambiguous', () => {
    const cands = pool([{ name: 'Acme', id: 1 }, { name: 'acme', id: 2 }, { name: 'Acme Corp', id: 3 }]);
    const exact = rank('vendors', 'ACME', cands, { limit: 1, exact: true });
    expect(exact.map((r) => [r.id, r.ambiguous]).sort()).toEqual([[1, true], [2, true]]);
    expect(rank('vendors', 'Acme Inc', cands, { limit: 5, exact: true })[0]?.match).toBe('none');
    const loose = rank('vendors', 'ACME', cands, { limit: 1, exact: false });
    expect(loose.map((r) => r.id).sort()).toEqual([1, 2]);
    // "Cloud Hybrid" also scores 1 (same words) and sorts before "hybrid cloud" by name, but never displaces an exact row.
    const tie = rank('intent-topics', 'hybrid cloud', pool([{ name: 'Cloud Hybrid', id: 'x' }, { name: 'Hybrid Cloud', id: 'a' }, { name: 'hybrid cloud', id: 'b' }]), { limit: 1, exact: false });
    expect(tie.map((r) => r.id).sort()).toEqual(['a', 'b']);
    expect(rank('vendors', 'Acme Corp', cands, { limit: 5, exact: true })).toHaveLength(1);
    expect(rank('vendors', 'Acme Corp', cands, { limit: 5, exact: true })[0]?.ambiguous).toBeUndefined();
  });
});

describe('normalisers (recorded shapes)', () => {
  it('intent topics: a bare list and {data: [...]}', () => {
    const rows = [{ id: 'abc123', name: 'Hybrid Cloud', category: 'Cloud' }];
    const want = [{ name: 'Hybrid Cloud', id: 'abc123', parent: 'Cloud' }];
    expect(spec('intent-topics').normalise(rows)).toEqual(want);
    expect(spec('intent-topics').normalise({ count: 1, data: rows })).toEqual(want);
    expect(spec('intent-topics').normalise({ count: 0 })).toBeNull();
  });

  it('categories keep a string id, the parent id and the path', () => {
    const value = {
      count: 1,
      categories: [{ category_id: '0A1B', category_code: 'CRM', category_name: 'CRM', category_parent_id: 'FF00', category_id_tree: [], category_name_tree: ['Software', 'CRM'], has_category_installs: true }],
    };
    expect(spec('categories').normalise(value)).toEqual([{ name: 'CRM', id: '0A1B', parent: 'FF00', path: 'Software > CRM' }]);
  });

  it('vendors keep an integer id and parent', () => {
    const value = { total: 1, has_more: false, credits_consumed: 0, vendors: [{ vendor_id: 42, vendor_name: 'Acme', vendor_parent_id: 7, product_count: 3 }] };
    expect(spec('vendors').normalise(value)).toEqual([{ name: 'Acme', id: 42, parent: 7 }]);
  });

  it('products: parent is the vendor name; the input is always action search', () => {
    expect(spec('products').normalise({ products: [{ product_id: 9, product_name: 'Widget', vendor_id: 42, vendor_name: 'Acme', category_id: 'X', category_name: 'Y' }] })).toEqual([
      { name: 'Widget', id: 9, parent: 'Acme' },
    ]);
    expect(spec('products').input('Widget')).toEqual({ action: 'search', filters: { product_name: 'Widget' }, limit: 50 });
  });

  it('industries (integer id, deduped), naics (code string, top parent) and sic (code string)', () => {
    const value = {
      results: [
        { matched_on: 'industry', industry: { industry_id: 5, industry_name: 'Software' }, naics: { naics_code: '511210', naics_name: 'Software Publishers', naics_top_parent_code: '51' }, sic: { sic_code: '7372', sic_name: 'Prepackaged Software' } },
        { matched_on: 'industry', industry: { industry_id: 5, industry_name: 'Software' }, naics: { naics_code: '541511', naics_name: 'Custom Programming', naics_top_parent_code: '54' }, sic: { sic_code: null, sic_name: null } },
      ],
      pagination: { total: 2, limit: 50, offset: 0, has_more: false, total_pages: 1 },
    };
    expect(spec('industries').normalise(value)).toEqual([{ name: 'Software', id: 5, parent: null }]);
    expect(spec('naics').normalise(value)).toEqual([
      { name: 'Software Publishers', id: '511210', parent: '51' },
      { name: 'Custom Programming', id: '541511', parent: '54' },
    ]);
    expect(spec('sic').normalise(value)).toEqual([{ name: 'Prepackaged Software', id: '7372', parent: null }]);
    expect(spec('naics').input('soft')).toEqual({ q: 'soft', taxonomy: 'naics', limit: 50 });
  });

  it('malformed rows are skipped, oversize responses capped, strings redacted', () => {
    const secret = 'tok_0123456789abcdefSECRET'; // gitleaks:allow
    registerSecret(secret);
    try {
      const vendors = [
        null,
        'x',
        { vendor_id: 'not-a-number-but-string-ok', vendor_name: '' },
        { vendor_id: { nested: true }, vendor_name: 'Bad id' },
        { vendor_id: 1, vendor_name: 'x'.repeat(1001) },
        { vendor_id: 2, vendor_name: `Leak ${secret}`, vendor_parent_id: 'p' },
        ...Array.from({ length: 500 }, (_, i) => ({ vendor_id: 100 + i, vendor_name: `V${i}` })),
      ];
      const out = spec('vendors').normalise({ vendors }) as Candidate[];
      expect(out[0]).toEqual({ name: 'Leak [REDACTED]', id: 2, parent: 'p' });
      expect(out).toHaveLength(MAX_CANDIDATES);
    } finally {
      clearSecrets();
    }
  });

  it('the table holds exactly the 7 documented kinds', () => {
    expect(KINDS.map((k) => k.kind)).toEqual([...LOOKUP_KINDS]);
    expect(LOOKUP_KINDS).toHaveLength(7);
  });
});

describe('lookup cache', () => {
  let dir: string;
  let prev: string | undefined;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hgi-lookup-unit-'));
    prev = process.env.HGI_CACHE_DIR;
    process.env.HGI_CACHE_DIR = dir;
  });
  afterEach(() => {
    if (prev === undefined) delete process.env.HGI_CACHE_DIR;
    else process.env.HGI_CACHE_DIR = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const entry = (fetched_at: number) => ({ fetched_at, mcp_version: 'v2', candidates: [{ name: 'CRM', id: 'A', parent: null, path: 'Software > CRM' }] });

  it('one directory per host, org and user; a hashed filename with no tool name; canonical input order', () => {
    const a = lookupCacheDir('https://h.example', 'org-a', 'user-1');
    expect(a.startsWith(path.join(dir, 'lookup'))).toBe(true);
    expect(lookupCacheDir('https://h.example', 'org-b', 'user-1')).not.toBe(a);
    expect(lookupCacheDir('https://h.example', 'org-a', 'user-2')).not.toBe(a);
    const f1 = lookupCacheFile(a, 'get_product_category', { categoryName: 'crm', limit: 50 });
    const f2 = lookupCacheFile(a, 'get_product_category', { limit: 50, categoryName: 'crm' });
    expect(f1).toBe(f2);
    expect(path.basename(f1)).toMatch(/^[0-9a-f]{16}\.json$/);
    expect(canonicalJson({ b: [1, { d: 1, c: 2 }], a: null })).toBe('{"a":null,"b":[1,{"c":2,"d":1}]}');
  });

  it('round-trips with mode 0600; expired, future, corrupt and malformed entries are misses', () => {
    const file = lookupCacheFile(lookupCacheDir('https://h.example', 'o', 'u'), 't', { q: 'x' });
    const now = 1_800_000_000_000;
    writeLookupCache(file, entry(now));
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(readLookupCache(file, now + 1000)).toEqual(entry(now));
    expect(readLookupCache(file, now + LOOKUP_CACHE_TTL_MS + 1)).toBeNull();
    expect(readLookupCache(file, now - 1)).toBeNull();
    fs.writeFileSync(file, '{not json');
    expect(readLookupCache(file, now)).toBeNull();
    fs.writeFileSync(file, JSON.stringify({ fetched_at: now, candidates: [{ name: 5, id: 'x' }] }));
    expect(readLookupCache(file, now)).toBeNull();
    expect(readLookupCache(path.join(dir, 'missing.json'), now)).toBeNull();
  });

  it('a server mcp_version that is not a version is not stored', () => {
    const file = lookupCacheFile(lookupCacheDir('https://h.example', 'o', 'u'), 't', { q: 'y' });
    writeLookupCache(file, { ...entry(Date.now()), mcp_version: 'Bearer abc.def.ghi' });
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).mcp_version).toBeNull();
  });
});

describe('the lookup hint', () => {
  it('matches the failing path tail, ignoring array indexes; longer keys first', () => {
    expect(lookupKindForPath(pointerSegments('/firmographics/industries/0/ids'))).toBe('industries');
    expect(lookupKindForPath(pointerSegments('/firmographics/naics_codes/codes/2'))).toBe('naics');
    expect(lookupKindForPath(pointerSegments('/spend/categories/ids'))).toBe('categories');
    expect(lookupKindForPath(pointerSegments('/category_ids/0'))).toBe('categories');
    expect(lookupKindForPath(pointerSegments('/intent/topics/ids'))).toBe('intent-topics');
    expect(lookupKindForPath(pointerSegments('/limit'))).toBeNull();
    expect(lookupKindForPath(pointerSegments('/industries'))).toBeNull();
  });

  it('message match is whole-word and case-sensitive', () => {
    expect(lookupKindInMessage('Invalid category_ids: XYZ is not a known id')).toBe('categories');
    expect(lookupKindInMessage('bad filters.category_id')).toBe('categories');
    expect(lookupKindInMessage('subcategory_ids_x is wrong')).toBeNull();
    expect(lookupKindInMessage('CATEGORY_IDS is wrong')).toBeNull();
    expect(lookupKindInMessage('naics_codes must be 6 digits')).toBe('naics');
  });

  it('adds lookup_kind and puts the hint before the old one; code unchanged', () => {
    const err = withLookupHint(new HgiError('tool_error', 'x', { hint: 'Old hint.', details: { tool: 't' } }), 'naics');
    expect(err.code).toBe('tool_error');
    expect(err.details).toEqual({ tool: 't', lookup_kind: 'naics' });
    expect(err.hint).toBe('Look up valid values with: hgi lookup naics "<name>". Old hint.');
    const plain = new HgiError('tool_error', 'x');
    expect(withLookupHint(plain, null)).toBe(plain);
  });

  it('a schema failure on a mapped field (nested and missing property) carries the hint; unmapped does not', () => {
    const tool = {
      name: 'search_like',
      inputSchema: {
        type: 'object',
        properties: {
          firmographics: {
            type: 'object',
            properties: {
              naics_codes: { type: 'object', properties: { codes: { type: 'array', items: { type: 'string', pattern: '^\\d{2,6}$' } } } },
              industries: { type: 'array', items: { type: 'object', properties: { ids: { type: 'array', items: { type: 'integer' } } }, required: ['ids'] } },
            },
          },
          limit: { type: 'integer' },
        },
      },
    };
    const fail = (input: unknown): HgiError => {
      try {
        assertValidInput(tool, input);
      } catch (e) {
        return e as HgiError;
      }
      throw new Error('expected a failure');
    };
    const naics = fail({ firmographics: { naics_codes: { codes: ['software'] } } });
    expect(naics.details?.lookup_kind).toBe('naics');
    expect(naics.details?.reason).toBe('schema');
    expect(naics.hint).toContain('hgi lookup naics');
    expect(naics.hint).toContain('See `hgi tools list --json`');
    expect(fail({ firmographics: { industries: [{}] } }).details?.lookup_kind).toBe('industries');
    const unmapped = fail({ limit: 'ten' });
    expect(unmapped.details?.lookup_kind).toBeUndefined();
    expect(unmapped.hint).toBe('See `hgi tools list --json` for the tool schema.');
    expect(Object.keys((unmapped.details?.errors as object[])[0] as object)).toEqual(['path', 'message']);
  });
});

describe('argument parsing', () => {
  it('--limit is a whole number 1-50', () => {
    expect(parseLimit(undefined)).toBe(5);
    expect(parseLimit('50')).toBe(50);
    for (const bad of ['0', '51', '1.5', 'x', '-1']) expect(() => parseLimit(bad)).toThrow(/--limit/);
  });

  it('name lines are trimmed; blank and # lines skipped', () => {
    expect(parseNameLines('  a \r\n\n# c\nb\n   \n')).toEqual(['a', 'b']);
  });
});

describe('docs and skill (requirement 13)', () => {
  const read = (p: string) => fs.readFileSync(p, 'utf8');
  it('every page carries its lookup items', () => {
    const readme = read('README.md');
    expect(readme).toContain('`hgi lookup');
    expect(readme).toContain('"Bash(hgi lookup *)"');
    const formats = read('docs/output-formats.md');
    for (const t of ['## `hgi lookup`', 'lookup_summary', '`--list`']) expect(formats).toContain(t);
    const codes = read('docs/exit-codes.md');
    for (const t of ['`lookup_unavailable`', '`unknown_kind`', '`bad_lookup_args`', '`bad_limit`', '`details.lookup_kind`', '## Partial output from `hgi lookup`']) expect(codes).toContain(t);
    expect(read('docs/security.md')).toMatch(/## `hgi lookup`[\s\S]*read-only[\s\S]*protected/);
    expect(read('docs/compatibility.md')).toContain('src/lookup/kinds.ts');
    expect(read('CONTRIBUTING.md')).toContain('src/lookup/kinds.ts');
    const skill = read('skills/hgi/SKILL.md');
    expect(skill).toContain('Look up canonical values with `hgi lookup` before filtering. Never guess ids or category names');
    expect(skill).toContain('"Bash(hgi lookup *)"');
  });
});
