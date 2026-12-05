import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { credentialsFile, makeSandbox, readCreds, runCli, runCliInPty, type CliResult, type Sandbox } from '../support/cli.js';
import { editCreds, errorBody, login, seedServer } from '../support/e2e.js';
import { FakeServer, textResult, type FakeTool, type ToolResult } from '../support/fake-server.js';

const server = new FakeServer();
let sb: Sandbox;

const ro = { readOnlyHint: true };
const TOOLS: FakeTool[] = [
  {
    name: 'list_intent_topics',
    inputSchema: { type: 'object', properties: { name: { type: 'string', minLength: 1 }, limit: { type: 'integer', minimum: 1 }, offset: { type: 'integer', minimum: 0 } } },
    annotations: ro,
  },
  {
    name: 'get_product_category',
    inputSchema: { type: 'object', properties: { categoryName: { type: 'string', minLength: 1 }, limit: { type: 'integer', minimum: 1, maximum: 50 } } },
    annotations: ro,
  },
  {
    name: 'get_vendor_information',
    inputSchema: { type: 'object', properties: { vendor_name: { type: 'string', minLength: 1 }, limit: { type: 'integer', minimum: 1, maximum: 50 } } },
    annotations: ro,
  },
  {
    name: 'product_search_and_enrich',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['search', 'enrich'] },
        filters: { type: 'object', properties: { product_name: { type: 'string', minLength: 1 } }, additionalProperties: false },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      required: ['action'],
    },
    annotations: ro,
  },
  {
    name: 'search_industries_naics_sic',
    inputSchema: {
      type: 'object',
      properties: { q: { type: 'string', minLength: 2 }, taxonomy: { type: 'string', enum: ['industry', 'naics', 'sic'] }, limit: { type: 'integer', minimum: 1, maximum: 500 } },
    },
    annotations: ro,
  },
  {
    name: 'company_spend',
    inputSchema: { type: 'object', properties: { hg_ids: { type: 'array', items: { type: 'string' } }, category_ids: { type: 'array', items: { type: 'string' } } } },
    annotations: ro,
  },
  {
    name: 'search_companies',
    inputSchema: {
      type: 'object',
      properties: {
        firmographics: {
          type: 'object',
          properties: {
            naics_codes: { type: 'object', properties: { codes: { type: 'array', items: { type: 'string', pattern: '^\\d{2,6}$' } } } },
            employees: { type: 'integer' },
          },
        },
      },
    },
    annotations: ro,
  },
];

const TOPICS = [
  { id: 't-hc', name: 'Hybrid Cloud', category: 'Cloud' },
  { id: 't-hcs', name: 'Hybrid Cloud Storage', category: 'Cloud' },
  { id: 't-hcm', name: 'Hybrid Cloud Management', category: 'Cloud' },
  { id: 't-db', name: 'Data Backup', category: 'Storage' },
  { id: 't-dbr', name: 'Data Backup and Recovery', category: 'Storage' },
  { id: 't-cloud', name: 'Cloud Computing', category: 'Cloud' },
  { id: 't-sec', name: 'Security', category: 'Security' },
  { id: 't-sec2', name: 'security', category: 'Other' },
  ...Array.from({ length: 8 }, (_, i) => ({ id: `t-hx${i}`, name: `Hybrid Cloud Extra ${i}`, category: 'Cloud' })),
];

type Args = Record<string, unknown>;

/** Recorded args per tool. */
let calls: Array<{ tool: string; args: Args }> = [];
let topicShape: 'object' | 'list' = 'object';
let cost: number | null = 0;

function substring(list: Array<{ name: string }>, needle: unknown) {
  const n = String(needle ?? '').toLowerCase();
  return list.filter((t) => t.name.toLowerCase().includes(n));
}

function handle(tool: string, fn: (args: Args) => ToolResult | Promise<ToolResult>): void {
  server.handlers.set(tool, (args) => {
    calls.push({ tool, args });
    return fn(args);
  });
}

function seedLookup(): void {
  seedServer(server);
  server.tools = server.tools.concat(TOOLS);
  calls = [];
  topicShape = 'object';
  cost = 0;
  handle('list_intent_topics', (a) => {
    const data = substring(TOPICS, a.name);
    return textResult(topicShape === 'list' ? data : { count: data.length, data }, cost);
  });
  handle('get_product_category', (a) =>
    textResult(
      {
        count: 1,
        categories: substring([{ name: 'CRM' }], a.categoryName).map(() => ({
          category_id: '0A1B2C3D4E5F60718293A4B5C6D7E8F9',
          category_code: 'CRM',
          category_name: 'CRM',
          category_parent_id: 'FFEEDDCCBBAA99887766554433221100',
          category_id_tree: [],
          category_name_tree: ['Software', 'CRM'],
          has_category_installs: true,
        })),
      },
      cost,
    ),
  );
  handle('get_vendor_information', (a) =>
    textResult({ total: 1, has_more: false, credits_consumed: 0, vendors: substring([{ name: 'Acme' }], a.vendor_name).map(() => ({ vendor_id: 42, vendor_name: 'Acme', vendor_parent_id: 7, product_count: 1 })) }, cost),
  );
  handle('product_search_and_enrich', (a) =>
    textResult({ count: 1, products: substring([{ name: 'Widget' }], (a.filters as Args | undefined)?.product_name).map(() => ({ product_id: 9, product_name: 'Widget', vendor_id: 42, vendor_name: 'Acme', category_id: null, category_name: null })) }, cost),
  );
  handle('search_industries_naics_sic', (a) =>
    textResult(
      {
        results: [
          {
            matched_on: a.taxonomy,
            industry: { industry_id: 5, industry_name: 'Software' },
            naics: { naics_code: '511210', naics_name: 'Software Publishers', naics_top_parent_code: '51' },
            sic: { sic_code: '7372', sic_name: 'Prepackaged Software' },
          },
        ],
        pagination: { total: 1, limit: 50, offset: 0, has_more: false, total_pages: 1 },
      },
      cost,
    ),
  );
}

const lookup = (args: string[], opts: { input?: string } = {}) => runCli(['lookup', ...args], sb.env, opts);

type Row = { kind: string; query: string; name: string | null; id: string | number | null; parent: unknown; score: number; match: string; path?: string; ambiguous?: boolean; error?: { code: string; message: string } };

function json(res: CliResult): Row[] {
  return JSON.parse(res.stdout) as Row[];
}

function stderrJson(res: CliResult): Array<Record<string, unknown>> {
  return res.stderr
    .split('\n')
    .filter((l) => l.startsWith('{') && !l.startsWith('{"schema"'))
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

const summaryOf = (res: CliResult) => stderrJson(res).find((l) => 'lookup_summary' in l)?.lookup_summary as Record<string, unknown>;
const creditOf = (res: CliResult) => stderrJson(res).find((l) => 'credit_cost' in l) as Record<string, unknown>;

function expectRefused(res: CliResult, reason: string): void {
  expect(res.code, res.stderr).toBe(2);
  expect(errorBody(res).error.details?.reason).toBe(reason);
  expect(server.toolCalls()).toHaveLength(0);
}

const ledgerFile = () => path.join(sb.configDir, 'ledger.jsonl');
const ledgerRows = (): Array<Record<string, unknown>> =>
  fs.existsSync(ledgerFile()) ? fs.readFileSync(ledgerFile(), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : [];

function walk(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}
const lookupFiles = () => walk(path.join(sb.cacheDir, 'lookup'));

/** Every token this sandbox has held, checked against everything a run left behind. */
function expectNoTokens(outputs: string[]): void {
  const creds = readCreds(sb);
  const tokens = [creds.access_token, creds.refresh_token];
  const texts = [...outputs, ...walk(sb.cacheDir).map((f) => fs.readFileSync(f, 'utf8'))];
  for (const t of tokens) for (const text of texts) expect(text).not.toContain(t);
}

const outputs: string[] = [];
beforeAll(() => server.start());
afterAll(() => server.stop());
beforeEach(async () => {
  seedLookup();
  sb = makeSandbox(server.base);
  await login(sb);
  server.requests = [];
  outputs.length = 0;
});
afterEach(() => {
  // Story 5 (no token leaks): every test's stdout, stderr and cache files are scanned.
  expectNoTokens(outputs);
  sb.cleanup();
});

async function run(args: string[], opts: { input?: string } = {}): Promise<CliResult> {
  const res = await lookup(args, opts);
  outputs.push(res.stdout, res.stderr);
  return res;
}

describe('Story 1: find the ids for names I know', () => {
  it('prints rows grouped by query in input order, sorted by score, at most 5 each', async () => {
    const res = await run(['intent-topics', 'hybrid cloud', 'data backup', '-f', 'json']);
    expect(res.code, res.stderr).toBe(0);
    const rows = json(res);
    expect(rows.map((r) => r.query)).toEqual([...Array(5).fill('hybrid cloud'), 'data backup', 'data backup']);
    for (const r of rows) expect(Object.keys(r)).toEqual(['kind', 'query', 'name', 'id', 'parent', 'score', 'match']);
    const hc = rows.filter((r) => r.query === 'hybrid cloud');
    expect(hc[0]).toEqual({ kind: 'intent-topics', query: 'hybrid cloud', name: 'Hybrid Cloud', id: 't-hc', parent: 'Cloud', score: 1, match: 'exact' });
    expect(hc.map((r) => r.score)).toEqual([...hc.map((r) => r.score)].sort((a, b) => b - a));
    expect(hc[1]).toMatchObject({ match: 'contains', score: 0.67 });
  });

  it('every format prints the same rows; --select keeps only the named fields', async () => {
    const base = json(await run(['intent-topics', 'data backup', '-f', 'json']));
    const jsonl = await run(['intent-topics', 'data backup', '-f', 'jsonl']);
    expect(jsonl.stdout.trim().split('\n').map((l) => JSON.parse(l))).toEqual(base);
    const yaml = await run(['intent-topics', 'data backup', '-f', 'yaml']);
    expect(YAML.parse(yaml.stdout)).toEqual(base);
    const csv = await run(['intent-topics', 'data backup', '-f', 'csv']);
    expect(csv.stdout.split('\r\n')[0]).toBe('kind,query,name,id,parent,score,match');
    expect(csv.stdout).toContain('intent-topics,data backup,Data Backup,t-db,Storage,1,exact');
    const table = await run(['intent-topics', 'data backup', '-f', 'table']);
    expect(table.stdout).toContain('Data Backup and Recovery');
    const sel = await run(['intent-topics', 'data backup', '-f', 'json', '--select', 'query,id']);
    expect(json(sel)).toEqual(base.map((r) => ({ query: r.query, id: r.id })));
  });

  it('a multi-word name with no hit falls back to at most 3 words of 3+ characters, longest first', async () => {
    const res = await run(['intent-topics', 'hybrid of cloud backup services', '-f', 'json']);
    expect(res.code, res.stderr).toBe(0);
    expect(calls.map((c) => c.args.name)).toEqual(['hybrid of cloud backup services', 'services', 'hybrid', 'backup']);
    const rows = json(res);
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(r.match).toBe('partial');
  });

  it('every kind normalises id, name and parent with the catalogue types; categories carry path', async () => {
    const one = async (kind: string, name: string) => json(await run([kind, name, '-f', 'json']))[0] as Row;
    expect(await one('categories', 'CRM')).toEqual({ kind: 'categories', query: 'CRM', name: 'CRM', id: '0A1B2C3D4E5F60718293A4B5C6D7E8F9', parent: 'FFEEDDCCBBAA99887766554433221100', score: 1, match: 'exact', path: 'Software > CRM' });
    expect(await one('vendors', 'acme')).toMatchObject({ name: 'Acme', id: 42, parent: 7, match: 'exact' });
    expect(await one('products', 'widget')).toMatchObject({ name: 'Widget', id: 9, parent: 'Acme' });
    expect(await one('industries', 'software')).toMatchObject({ name: 'Software', id: 5, parent: null });
    expect(await one('naics', 'software publishers')).toMatchObject({ name: 'Software Publishers', id: '511210', parent: '51' });
    expect(await one('sic', 'prepackaged software')).toMatchObject({ name: 'Prepackaged Software', id: '7372', parent: null });
    const products = calls.filter((c) => c.tool === 'product_search_and_enrich');
    expect(products.length).toBeGreaterThan(0);
    for (const c of products) expect(c.args.action).toBe('search');
    expect(calls.filter((c) => c.tool === 'search_industries_naics_sic').map((c) => c.args.taxonomy)).toEqual(['industry', 'naics', 'sic']);
  });

  it('intent topics answered as a bare list work the same', async () => {
    topicShape = 'list';
    const rows = json(await run(['intent-topics', 'security', '-f', 'json', '--refresh']));
    expect(rows.map((r) => r.id).sort()).toEqual(['t-sec', 't-sec2']);
  });
});

describe('Story 2: turn my whole list into a name→id map', () => {
  const file = (text: string) => {
    const f = path.join(sb.dir, 'topics.txt');
    fs.writeFileSync(f, text);
    return f;
  };

  it('--file --exact prints one exact row per name in file order, skipping blank and # lines; - reads stdin', async () => {
    const text = '# curated\nData Backup\n\n  hybrid cloud  \nData Backup\n';
    const res = await run(['intent-topics', '--file', file(text), '--exact', '-f', 'json']);
    expect(res.code, res.stderr).toBe(0);
    expect(json(res).map((r) => [r.query, r.id])).toEqual([['Data Backup', 't-db'], ['hybrid cloud', 't-hc'], ['Data Backup', 't-db']]);
    expect(calls).toHaveLength(2);
    const stdin = await run(['intent-topics', '--file', '-', '--exact', '-f', 'json'], { input: text });
    expect(json(stdin).map((r) => r.id)).toEqual(['t-db', 't-hc', 't-db']);
  });

  it('a name with no exact match prints one none row, exits 0, and the summary lists it (JSON when piped)', async () => {
    const res = await run(['intent-topics', 'Data Backup', 'quantum widgets', '--exact', '-f', 'json']);
    expect(res.code, res.stderr).toBe(0);
    expect(json(res)[1]).toEqual({ kind: 'intent-topics', query: 'quantum widgets', name: null, id: null, parent: null, score: 0, match: 'none' });
    expect(summaryOf(res)).toEqual({ names: 2, matched: 1, not_found: ['quantum widgets'], ambiguous: 0, failed: 0 });
  });

  it('on a terminal the summary is one plain line', async () => {
    const res = await runCliInPty(['lookup', 'intent-topics', 'Data Backup', 'quantum widgets', '--exact', '-f', 'json'], sb.env);
    if (res === null) return;
    outputs.push(res.stdout);
    expect(res.stdout).toContain('lookup: 1 of 2 names matched; 1 not found: "quantum widgets"');
    expect(res.stdout).toMatch(/credit_cost: 0 \(\d+ calls? sent, \d+ from cache\)/);
  });

  it('two exact matches print both, marked ambiguous, and the summary counts 1 ambiguous', async () => {
    const res = await run(['intent-topics', 'Security', '--exact', '-f', 'json']);
    expect(res.code, res.stderr).toBe(0);
    expect(json(res).map((r) => [r.id, r.ambiguous]).sort()).toEqual([['t-sec', true], ['t-sec2', true]]);
    expect(summaryOf(res)).toMatchObject({ matched: 1, ambiguous: 1 });
  });

  it('guards: credentials file and cache dir refused; names plus --file or neither refused; nothing sent', async () => {
    expectRefused(await run(['intent-topics', '--file', credentialsFile(sb)]), 'protected_path');
    fs.mkdirSync(sb.cacheDir, { recursive: true });
    const inCache = path.join(sb.cacheDir, 'names.txt');
    fs.writeFileSync(inCache, 'x\n');
    expectRefused(await run(['intent-topics', '--file', inCache]), 'protected_path');
    expectRefused(await run(['intent-topics', 'x', '--file', file('y\n')]), 'bad_lookup_args');
    expectRefused(await run(['intent-topics']), 'bad_lookup_args');
    expectRefused(await run(['intent-topics', '--file', file('# only\n\n')]), 'bad_lookup_args');
    expectRefused(await run(['--list', 'intent-topics']), 'bad_lookup_args');
    expectRefused(await run([]), 'bad_lookup_args');
  });

  it('--limit outside 1-50 is refused before anything is sent', async () => {
    for (const bad of ['0', '1.5', '51']) expectRefused(await run(['intent-topics', 'x', '--limit', bad]), 'bad_limit');
    expect(json(await run(['intent-topics', 'hybrid cloud', '--limit', '2', '-f', 'json']))).toHaveLength(2);
  });
});

describe('Story 3: see what I can look up', () => {
  it('--list prints one row per kind and sends only tools/list', async () => {
    const res = await run(['--list', '-f', 'json']);
    expect(res.code, res.stderr).toBe(0);
    const rows = JSON.parse(res.stdout) as Array<Record<string, unknown>>;
    expect(rows.map((r) => r.kind)).toEqual(['intent-topics', 'categories', 'vendors', 'products', 'industries', 'naics', 'sic']);
    for (const r of rows) expect(Object.keys(r)).toEqual(['kind', 'tool', 'available', 'filter_fields', 'note']);
    expect(rows.every((r) => r.available === true)).toBe(true);
    const categories = rows.find((r) => r.kind === 'categories') as Record<string, string>;
    expect(categories.note).toMatch(/spend/);
    expect(categories.filter_fields).toContain('category_ids');
    expect(server.toolCalls()).toHaveLength(0);
    expect(server.requests.some((r) => r.rpcMethod === 'tools/list')).toBe(true);
  });

  it('a tool the server does not offer shows its kind as unavailable', async () => {
    server.tools = server.tools.filter((t) => t.name !== 'get_vendor_information');
    const rows = JSON.parse((await run(['--list', '-f', 'json'])).stdout) as Array<Record<string, unknown>>;
    expect(rows.filter((r) => !r.available).map((r) => r.kind)).toEqual(['vendors']);
  });
});

describe('Story 4: repeat lookups are instant and free', () => {
  it('a second run within 24 hours sends no tools/call, adds no ledger row and reports the cache hits', async () => {
    const first = await run(['vendors', 'acme', '-f', 'json']);
    expect(first.code, first.stderr).toBe(0);
    expect(server.toolCalls()).toHaveLength(1);
    expect(creditOf(first)).toEqual({ credit_cost: 0, calls_sent: 1, calls_cached: 0 });
    const ledger = ledgerRows();
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ verb: 'call', tool: 'get_vendor_information', label: 'lookup' });

    const second = await run(['vendors', 'acme', '-f', 'json']);
    expect(second.code, second.stderr).toBe(0);
    expect(json(second)).toEqual(json(first));
    expect(server.toolCalls()).toHaveLength(1);
    expect(ledgerRows()).toHaveLength(1);
    expect(creditOf(second)).toEqual({ credit_cost: 0, calls_sent: 0, calls_cached: 1 });
  });

  it('an entry older than 24 hours is re-fetched; --refresh re-fetches and rewrites; a corrupt entry is a miss', async () => {
    await run(['vendors', 'acme']);
    const [file] = lookupFiles();
    const entry = JSON.parse(fs.readFileSync(file as string, 'utf8')) as { fetched_at: number };
    fs.writeFileSync(file as string, JSON.stringify({ ...entry, fetched_at: Date.now() - 25 * 3600_000 }));
    await run(['vendors', 'acme']);
    expect(server.toolCalls()).toHaveLength(2);

    const before = (JSON.parse(fs.readFileSync(file as string, 'utf8')) as { fetched_at: number }).fetched_at;
    await new Promise((r) => setTimeout(r, 5));
    await run(['vendors', 'acme', '--refresh']);
    expect(server.toolCalls()).toHaveLength(3);
    expect((JSON.parse(fs.readFileSync(file as string, 'utf8')) as { fetched_at: number }).fetched_at).toBeGreaterThan(before);

    fs.writeFileSync(file as string, '{corrupt');
    const res = await run(['vendors', 'acme', '-f', 'json']);
    expect(res.code, res.stderr).toBe(0);
    expect(json(res)[0]?.id).toBe(42);
    expect(server.toolCalls()).toHaveLength(4);
  });

  it('entries are 0600 under lookup/<host>-<org>-<userHash>/ with a hashed name; other users and orgs never share them', async () => {
    await run(['vendors', 'acme']);
    const files = lookupFiles();
    expect(files).toHaveLength(1);
    const rel = path.relative(path.join(sb.cacheDir, 'lookup'), files[0] as string).split(path.sep);
    expect(rel[0]).toMatch(/^127\.0\.0\.1.*-example-org-[0-9a-f]{12}$/);
    expect(rel[1]).toMatch(/^[0-9a-f]{16}\.json$/);
    expect(rel[1]).not.toContain('vendor');
    expect(fs.statSync(files[0] as string).mode & 0o777).toBe(0o600);

    editCreds(sb, (c) => {
      (c.organization as Record<string, unknown>).slug = 'other-org';
    });
    await run(['vendors', 'acme']);
    expect(server.toolCalls()).toHaveLength(2);
    editCreds(sb, (c) => {
      (c.organization as Record<string, unknown>).slug = 'example-org';
      (c.user as Record<string, unknown>).id = 'user-2';
    });
    await run(['vendors', 'acme']);
    expect(server.toolCalls()).toHaveLength(3);
    expect(lookupFiles()).toHaveLength(3);
  });

  it('error responses and responses without rows are never cached', async () => {
    handle('get_vendor_information', () => ({ isError: true, content: [{ type: 'text', text: 'boom' }] }));
    expect((await run(['vendors', 'acme'])).code).toBe(3);
    handle('get_vendor_information', () => textResult({ nothing: true }, 0));
    expect((await run(['vendors', 'acme'])).code).toBe(3);
    expect(lookupFiles()).toHaveLength(0);
  });

  it('--label tags the ledger rows; a billed catalogue call is called out', async () => {
    cost = 3;
    const res = await run(['vendors', 'acme', '--label', 'demo/pass-1']);
    expect(res.code, res.stderr).toBe(0);
    expect(ledgerRows()[0]).toMatchObject({ verb: 'call', label: 'demo/pass-1', credit_cost: 3 });
    expect(creditOf(res)).toEqual({ credit_cost: 3, calls_sent: 1, calls_cached: 0, billed: true });
    const pty = await runCliInPty(['lookup', 'vendors', 'acme', '--refresh', '-f', 'json'], sb.env);
    if (pty) {
      outputs.push(pty.stdout);
      expect(pty.stdout).toContain('credit_cost: 3 (a catalogue tool billed; expected 0) (1 call sent, 0 from cache)');
    }
  });

  it('calls_sent and credit_cost count a governance_unavailable re-send', async () => {
    let n = 0;
    handle('get_vendor_information', () => {
      n += 1;
      if (n === 1) return { isError: true, content: [{ type: 'text', text: 'budget check unavailable' }], _meta: { errorCode: 'governance_unavailable', creditCost: 2 } };
      return textResult({ vendors: [{ vendor_id: 42, vendor_name: 'Acme' }], total: 1, has_more: false, credits_consumed: 0 }, 0);
    });
    const res = await run(['vendors', 'acme', '--retries', '2', '--retry-budget', '60']);
    expect(res.code, res.stderr).toBe(0);
    // The refused attempt's reported cost counts too, so the billing flag is not lost behind a free success.
    expect(creditOf(res)).toEqual({ credit_cost: 2, calls_sent: 2, calls_cached: 0, billed: true });
    expect(ledgerRows()).toHaveLength(2);
  });
});

describe('Story 5: a lookup that cannot run fails clearly and sends nothing', () => {
  it('a missing tool, or one not marked read-only, is lookup_unavailable with nothing sent', async () => {
    server.tools = server.tools.filter((t) => t.name !== 'list_intent_topics');
    let res = await run(['intent-topics', 'x']);
    expectRefused(res, 'lookup_unavailable');
    expect(errorBody(res).error.details).toMatchObject({ kind: 'intent-topics', tool: 'list_intent_topics' });
    expect(errorBody(res).error.message).toContain('list_intent_topics');

    server.tools = server.tools.concat({ ...(TOOLS[0] as FakeTool), annotations: { readOnlyHint: false } });
    res = await run(['intent-topics', 'x']);
    expectRefused(res, 'lookup_unavailable');
  });

  it('an unknown kind lists the 7 valid kinds; nothing sent', async () => {
    const res = await run(['topics', 'x']);
    expectRefused(res, 'unknown_kind');
    for (const k of ['intent-topics', 'categories', 'vendors', 'products', 'industries', 'naics', 'sic']) expect(errorBody(res).error.message).toContain(k);
    expect(server.requests.filter((r) => r.rpcMethod)).toHaveLength(0);
  });

  it('a name that fails the tool schema is refused before the first call', async () => {
    expectRefused(await run(['industries', 'software', 'x']), 'schema');
  });

  it('a tool error for one name of three: the others print, that row carries error, exit 3', async () => {
    handle('get_vendor_information', (a) =>
      a.vendor_name === 'bad'
        ? { isError: true, content: [{ type: 'text', text: 'vendor search failed' }] }
        : textResult({ vendors: [{ vendor_id: 42, vendor_name: 'Acme' }, { vendor_id: 43, vendor_name: 'Globex' }].filter((v) => v.vendor_name.toLowerCase() === a.vendor_name), total: 1, has_more: false, credits_consumed: 0 }, 0),
    );
    const res = await run(['vendors', 'acme', 'bad', 'globex', '-f', 'json']);
    expect(res.code, res.stderr).toBe(3);
    const rows = JSON.parse(res.stdout) as Row[];
    expect(rows.map((r) => [r.query, r.id ?? r.error?.code])).toEqual([['acme', 42], ['bad', 'tool_error'], ['globex', 43]]);
    expect(rows[1]).toEqual({ kind: 'vendors', query: 'bad', error: { code: 'tool_error', message: 'vendor search failed' } });
    expect(errorBody(res).error).toMatchObject({ code: 'tool_error', details: { failed_names: 1, rows_emitted: 3, calls_made: 3 } });
    expect(summaryOf(res)).toMatchObject({ failed: 1, matched: 2 });
  });

  it('a response without its rows array is that name\'s unexpected_response row; the rest print; exit 3', async () => {
    handle('get_vendor_information', (a) => (a.vendor_name === 'odd' ? textResult({ surprise: 1 }, 0) : textResult({ vendors: [{ vendor_id: 42, vendor_name: 'Acme' }] }, 0)));
    const res = await run(['vendors', 'odd', 'acme', '-f', 'json']);
    expect(res.code, res.stderr).toBe(3);
    const rows = JSON.parse(res.stdout) as Row[];
    expect(rows[0]?.error?.code).toBe('unexpected_response');
    expect(rows[1]?.id).toBe(42);
    expect(lookupFiles()).toHaveLength(1);
  });

  it('a credit refusal stops at once, keeping the rows so far, with rows_emitted and calls_made', async () => {
    handle('get_vendor_information', (a) =>
      a.vendor_name === 'b'
        ? { isError: true, content: [{ type: 'text', text: 'Credit limit reached.' }], _meta: { errorCode: 'credit_limit_exceeded' } }
        : textResult({ vendors: [{ vendor_id: 1, vendor_name: 'a' }] }, 0),
    );
    const res = await run(['vendors', 'a', 'b', 'c', '-f', 'jsonl']);
    expect(res.code).toBe(6);
    expect(res.stdout.trim().split('\n').map((l) => (JSON.parse(l) as Row).query)).toEqual(['a']);
    expect(errorBody(res).error.details).toMatchObject({ rows_emitted: 1, calls_made: 2 });
    expect(server.toolCalls()).toHaveLength(2);
  });

  it('a lost connection after sending is outcome_unknown, never re-sent, and stops', async () => {
    let n = 0;
    handle('get_vendor_information', () => {
      n += 1;
      if (n === 1) server.faults.push({ match: { rpcMethod: 'tools/call' }, status: 0, destroy: true, times: 5 });
      return textResult({ vendors: [{ vendor_id: 1, vendor_name: 'a' }] }, 0);
    });
    const res = await run(['vendors', 'a', 'b', 'c', '-f', 'json', '--retries', '3']);
    expect(res.code).toBe(7);
    expect(errorBody(res).error.details).toMatchObject({ outcome_unknown: true, rows_emitted: 1, calls_made: 2 });
    expect(server.toolCalls()).toHaveLength(2);
    expect((JSON.parse(res.stdout) as Row[]).map((r) => r.query)).toEqual(['a']);
  });

  it('a hostile response echoing the token reaches no output, --out file or cache file', async () => {
    const { access_token } = readCreds(sb);
    handle('get_vendor_information', () => textResult({ vendors: [{ vendor_id: 1, vendor_name: `Acme ${access_token}`, vendor_parent_id: access_token }] }, 0));
    const out = path.join(sb.dir, 'rows.json');
    const res = await run(['vendors', 'acme', `nothing ${access_token}`, '--out', out, '-f', 'json']);
    expect(res.code, res.stderr).toBe(0);
    const written = fs.readFileSync(out, 'utf8');
    outputs.push(written);
    expect(written).toContain('[REDACTED]');
    expect(lookupFiles().length).toBeGreaterThan(0);
  });
});

describe('Story 6: a wrong filter value points me to the fix', () => {
  it('a tool error naming category_ids carries lookup_kind and the hint; code and exit unchanged', async () => {
    server.handlers.set('company_spend', () => ({ isError: true, content: [{ type: 'text', text: 'Unknown id in category_ids: ZZZ' }] }));
    const res = await runCli(['call', 'company_spend', '--input', '{"category_ids":["ZZZ"]}'], sb.env);
    outputs.push(res.stdout, res.stderr);
    expect(res.code).toBe(3);
    const err = errorBody(res).error;
    expect(err.code).toBe('tool_error');
    expect(err.details?.lookup_kind).toBe('categories');
    expect(err.hint).toContain('hgi lookup categories');
  });

  it('a JSON-RPC error naming the field gets the hint too', async () => {
    server.faults.push({ match: { rpcMethod: 'tools/call' }, status: 200, rpcError: { code: -32602, message: 'Invalid params: category_ids must be hex' }, times: 1 });
    const res = await runCli(['call', 'company_spend', '--input', '{"category_ids":["ZZZ"]}'], sb.env);
    outputs.push(res.stdout, res.stderr);
    expect(res.code).toBe(3);
    expect(errorBody(res).error.details?.lookup_kind).toBe('categories');
  });

  it('a client-side schema failure on naics_codes carries the hint; an unmapped field keeps its original hint', async () => {
    const res = await runCli(['call', 'search_companies', '--input', '{"firmographics":{"naics_codes":{"codes":["software"]}}}'], sb.env);
    outputs.push(res.stdout, res.stderr);
    expect(res.code).toBe(2);
    const err = errorBody(res).error;
    expect(err.details).toMatchObject({ reason: 'schema', lookup_kind: 'naics' });
    expect(err.hint).toMatch(/^Look up valid values with: hgi lookup naics "<name>"\. See `hgi tools list --json`/);
    expect(server.toolCalls()).toHaveLength(0);

    const other = await runCli(['call', 'search_companies', '--input', '{"firmographics":{"employees":"many"}}'], sb.env);
    outputs.push(other.stdout, other.stderr);
    expect(errorBody(other).error.details?.lookup_kind).toBeUndefined();
    expect(errorBody(other).error.hint).toBe('See `hgi tools list --json` for the tool schema.');
  });
});
