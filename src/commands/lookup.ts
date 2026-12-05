import type { Command } from 'commander';
import { protectedDirs } from '../config.js';
import { HgiError } from '../errors.js';
import { ledgerPath, parseLabel } from '../ledger.js';
import { lookupCacheDir } from '../lookup/cache.js';
import { KINDS, kindSpec, LOOKUP_KINDS, type KindSpec } from '../lookup/kinds.js';
import { runLookup } from '../lookup/run.js';
import { openSession } from '../mcp/session.js';
import { verbFor, type McpTool } from '../mcp/tools.js';
import { readInputFile } from '../output/out-file.js';
import { buildContext } from './context.js';
import { emit, preflightOutput } from './emit.js';
import { freshToolList, governanceFor, ledgerRecorder, parseTimeoutMs, transportRetryOptions } from './invoke.js';
import { readStdin } from './io.js';
import { resolveRetryOptions } from './retry-options.js';
import { mcpCacheKey } from './tools.js';

interface LookupOptions {
  list?: boolean;
  file?: string;
  exact?: boolean;
  limit?: string;
  refresh?: boolean;
  format?: string;
  select?: string;
  out?: string;
  label?: string;
  timeout: string;
  retries?: string;
  retryBudget?: string;
}

export const DEFAULT_LIMIT = 5;
export const MAX_LIMIT = 50;

function usage(message: string, reason: string, extra: Record<string, unknown> = {}, hint = 'Run `hgi lookup --help` for usage. Nothing was sent.'): HgiError {
  return new HgiError('invalid_input', message, { hint, details: { reason, ...extra } });
}

export function parseLimit(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_LIMIT;
  const n = /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_LIMIT) {
    throw usage(`--limit must be a whole number from 1 to ${MAX_LIMIT}, not "${raw}".`, 'bad_limit');
  }
  return n;
}

/** One name per line: trimmed, blank lines and `#` comments skipped. */
export function parseNameLines(text: string): string[] {
  return text
    .split(/\r\n|\r|\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#'));
}

function resolveKind(kind: string): KindSpec {
  const spec = kindSpec(kind);
  if (!spec) {
    throw usage(`Unknown lookup kind "${kind}". Use one of: ${LOOKUP_KINDS.join(', ')}.`, 'unknown_kind', { kind, kinds: [...LOOKUP_KINDS] }, 'Run `hgi lookup --list` to see what each kind looks up. Nothing was sent.');
  }
  return spec;
}

async function readNames(names: string[], file: string | undefined): Promise<string[]> {
  if (names.length > 0 && file !== undefined) throw usage('Pass names on the command line or --file, not both.', 'bad_lookup_args');
  if (names.length === 0 && file === undefined) throw usage('Give at least one name to look up, or --file <path|->.', 'bad_lookup_args');
  if (file === undefined) {
    const trimmed = names.map((n) => n.trim());
    if (trimmed.some((n) => n.length === 0)) throw usage('A name to look up is empty.', 'bad_lookup_args');
    return trimmed;
  }
  const text = file === '-' ? await readStdin() : readInputFile(file, protectedDirs(), {}, '--file');
  const lines = parseNameLines(text);
  if (lines.length === 0) throw usage('--file holds no names (only blank lines or # comments).', 'bad_lookup_args');
  return lines;
}

/** The kind's tool from a fresh tool list; missing or not read-only fails with exit 2 before anything is sent. */
function availableTool(spec: KindSpec, tools: McpTool[]): McpTool {
  const tool = tools.find((t) => t.name === spec.tool);
  if (tool && verbFor(tool) === 'call') return tool;
  const why = tool ? 'is not marked read-only' : 'is not offered to you by this server';
  throw new HgiError('invalid_input', `Cannot look up ${spec.kind}: the tool ${spec.tool} ${why}.`, {
    hint: tool
      ? 'hgi only sends read-only tools from `hgi lookup`. Nothing was sent.'
      : 'Run `hgi lookup --list` to see which kinds are available, or `hgi tools list` for every tool. Nothing was sent.',
    details: { reason: 'lookup_unavailable', kind: spec.kind, tool: spec.tool },
  });
}

async function runList(opts: LookupOptions, cmd: Command): Promise<void> {
  preflightOutput({ format: opts.format, select: opts.select, out: opts.out });
  const timeoutMs = parseTimeoutMs(opts.timeout);
  const retry = transportRetryOptions(resolveRetryOptions({ retries: opts.retries, retryBudget: opts.retryBudget }));
  const ctx = buildContext(cmd);
  const creds = ctx.tokens.loadCredentials();
  const session = await openSession(ctx, { timeoutMs, retry });
  let tools: McpTool[];
  try {
    tools = await freshToolList(session, ctx, creds);
  } finally {
    await session.close();
  }
  const rows = KINDS.map((k) => {
    const tool = tools.find((t) => t.name === k.tool);
    return { kind: k.kind, tool: k.tool, available: tool !== undefined && verbFor(tool) === 'call', filter_fields: k.filterFields.join(', '), note: k.note };
  });
  await emit(rows, { format: opts.format, select: opts.select, out: opts.out });
}

async function runLookupCommand(kind: string | undefined, names: string[], opts: LookupOptions, cmd: Command): Promise<void> {
  if (opts.list) {
    if (kind !== undefined || names.length > 0 || opts.file !== undefined) {
      throw usage('--list takes no kind, names or --file.', 'bad_lookup_args');
    }
    await runList(opts, cmd);
    return;
  }
  if (kind === undefined) throw usage('Name a kind to look up, or pass --list.', 'bad_lookup_args', {}, `Kinds: ${LOOKUP_KINDS.join(', ')}. Nothing was sent.`);
  const spec = resolveKind(kind);
  const limit = parseLimit(opts.limit);
  preflightOutput({ format: opts.format, select: opts.select, out: opts.out });
  const timeoutMs = parseTimeoutMs(opts.timeout);
  const retryOptions = resolveRetryOptions({ retries: opts.retries, retryBudget: opts.retryBudget });
  const transportRetry = transportRetryOptions(retryOptions);
  const label = parseLabel(opts.label) ?? 'lookup';
  const list = await readNames(names, opts.file);
  const ledger = ledgerPath();

  const ctx = buildContext(cmd);
  const creds = ctx.tokens.loadCredentials();
  const session = await openSession(ctx, { timeoutMs, retry: transportRetry });
  try {
    const tool = availableTool(spec, await freshToolList(session, ctx, creds));
    await runLookup({
      session,
      spec,
      tool,
      names: list,
      limit,
      exact: Boolean(opts.exact),
      refresh: Boolean(opts.refresh),
      cacheDir: lookupCacheDir(...mcpCacheKey(ctx.base, creds)),
      format: opts.format,
      select: opts.select,
      out: opts.out,
      governance: governanceFor('call', retryOptions, transportRetry),
      record: ledgerRecorder(ctx, session, ledger, 'call', tool.name, label),
    });
  } finally {
    await session.close();
  }
}

export function registerLookupCommands(program: Command): void {
  program
    .command('lookup [kind] [names...]')
    .description('Turn names into the ids filters need (intent topics, categories, vendors, products, industries, NAICS, SIC)')
    .option('--list', 'list the kinds, the filter fields their ids feed, and whether each is available to you')
    .option('--file <path>', 'read names from a file, one per line (- reads stdin); blank lines and # comments are skipped')
    .option('--exact', 'keep only exact (case- and space-insensitive) matches; a name with several prints them all, marked ambiguous')
    .option('--limit <n>', `keep at most n matches per name, 1-${MAX_LIMIT} (default ${DEFAULT_LIMIT})`)
    .option('--refresh', 'ignore the 24-hour lookup cache (fresh answers are still cached)')
    .option('-f, --format <format>', 'json|jsonl|csv|yaml|table')
    .option('--select <fields>', 'keep only these comma-separated fields')
    .option('--out <file>', 'write the rows to a new file instead of stdout')
    .option('--label <label>', 'tag the calls in the local credit ledger (default: lookup)')
    .option('--timeout <seconds>', 'per-request timeout (each attempt; retry waits are extra)', '120')
    .option('--retries <n>', 'retry rate limits and outages up to n times each, 0-20 (also $HGI_RETRIES)')
    .option('--retry-budget <seconds>', 'most seconds one request may spend waiting between retries, at most 3600 (also $HGI_RETRY_BUDGET)')
    .addHelpText(
      'after',
      [
        '',
        `Kinds: ${LOOKUP_KINDS.join(', ')}. \`hgi lookup --list\` shows which filter fields each feeds.`,
        'Each name is sent whole; when that finds nothing, up to 3 of its words (3+ characters, longest first).',
        'Rows: {kind, query, name, id, parent, score, match}; match is exact, contains, partial or none.',
        'A name with no match prints one row with id null and match "none"; the run still exits 0, and stderr',
        'gets a summary line. Answers are cached for 24 hours per call; catalogue tools cost 0 credits.',
      ].join('\n'),
    )
    .action((kind: string | undefined, names: string[], opts: LookupOptions, c: Command) => runLookupCommand(kind, names, opts, c));
}
