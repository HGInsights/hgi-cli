import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { HgiError, toHgiError } from '../errors.js';
import { isRowFailure } from '../commands/batch.js';
import { writeRowsText } from '../commands/emit.js';
import { reportLookupCredit, reportLookupSummary, reportRetry, type LookupSummary } from '../commands/io.js';
import { sendWithRetry } from '../commands/retry.js';
import { creditCostOf, interpretResult } from '../mcp/result.js';
import type { McpSession } from '../mcp/session.js';
import type { McpTool } from '../mcp/tools.js';
import { assertValidInput } from '../mcp/validate.js';
import { defaultFormat, formatValue, parseFormat, type Format } from '../output/format.js';
import { escapeJsonForTerminal } from '../output/sanitize.js';
import { applySelect } from '../output/select.js';
import { writeStream } from '../output/stdout.js';
import { redact } from '../redact.js';
import { lookupCacheFile, readLookupCache, writeLookupCache } from './cache.js';
import type { Candidate, KindSpec } from './kinds.js';
import { fallbackWords, normaliseName, rank, type LookupRow, type Pooled } from './match.js';

export interface LookupRunOptions {
  session: McpSession;
  spec: KindSpec;
  tool: McpTool;
  /** The names in input order, trimmed; duplicates allowed (looked up once, printed at each position). */
  names: string[];
  limit: number;
  exact: boolean;
  refresh: boolean;
  /** This user's lookup cache directory. */
  cacheDir: string;
  format?: string;
  select?: string;
  out?: string;
  governance: { retries: number; budgetMs: number };
  /** Records one result in the credit ledger. Never throws. */
  record: (result: CallToolResult) => Promise<void>;
}

interface ErrorRow {
  kind: string;
  query: string;
  error: { code: string; message: string };
}

type OutRow = LookupRow | ErrorRow;

/** A response with no rows array to read: becomes that name's error row, like `--ids`. */
class UnexpectedResponse extends Error {}

class LookupRun {
  readonly rows: OutRow[] = [];
  /** Results that came back (every attempt, governance re-sends included) that reported a cost. */
  resultsWithCost = 0;
  /** `tools/call` sends at the start, so `sent()` counts re-sends (governance, transport retries) too. */
  readonly sendsBefore: number;
  cached = 0;
  creditSum = 0;
  /** Per distinct name (normalised key): its rows, computed once. */
  readonly results = new Map<string, LookupRow[] | ErrorRow['error']>();

  constructor(
    readonly opts: LookupRunOptions,
    readonly format: Format,
    readonly streaming: boolean,
  ) {
    this.sendsBefore = opts.session.state.toolsCallSends;
  }

  /** Every `tools/call` actually sent so far, re-sends included. */
  sent(): number {
    return this.opts.session.state.toolsCallSends - this.sendsBefore;
  }

  /** The sum of every cost reported, over every attempt. 0 when nothing was sent; null when nothing reported one. */
  creditCost(): number | null {
    if (this.sent() === 0) return 0;
    return this.resultsWithCost > 0 ? this.creditSum : null;
  }

  /** One tool call's candidates, from the cache when a fresh entry exists. Null: the response had no rows array. */
  async candidates(input: Record<string, unknown>): Promise<Candidate[]> {
    const { opts } = this;
    const file = lookupCacheFile(opts.cacheDir, opts.tool.name, input);
    if (!opts.refresh) {
      const hit = readLookupCache(file);
      if (hit) {
        this.cached += 1;
        return hit.candidates;
      }
    }
    assertValidInput(opts.tool, input);
    const { result } = await sendWithRetry(opts.session, opts.tool.name, input, {
      ...opts.governance,
      // Every attempt that came back is billed as it reports, refusals included: one ledger row and its cost.
      record: async (r) => {
        await opts.record(r);
        const cost = creditCostOf(r);
        if (cost !== null) {
          this.resultsWithCost += 1;
          this.creditSum += cost;
        }
        return null;
      },
      report: reportRetry,
    });
    const outcome = interpretResult(result, opts.tool.name);
    const found = opts.spec.normalise(outcome.value);
    if (found === null) throw new UnexpectedResponse(`The ${opts.tool.name} response has no rows to read.`);
    writeLookupCache(file, { fetched_at: Date.now(), mcp_version: opts.session.state.mcpVersion, candidates: found });
    return found;
  }

  /** The whole name first; when it finds nothing, up to 3 single words, pooled as partial matches. */
  async lookUp(name: string): Promise<LookupRow[] | ErrorRow['error']> {
    const { spec, limit, exact } = this.opts;
    try {
      const pooled: Pooled[] = (await this.candidates(spec.input(name))).map((c) => ({ ...c, viaFallback: false }));
      if (pooled.length === 0) {
        for (const word of fallbackWords(name)) {
          pooled.push(...(await this.candidates(spec.input(word))).map((c) => ({ ...c, viaFallback: true })));
        }
      }
      return rank(spec.kind, redact(name), pooled, { limit, exact });
    } catch (raw) {
      if (raw instanceof UnexpectedResponse) return { code: 'unexpected_response', message: raw.message };
      const err = toHgiError(raw);
      if (!isRowFailure(err)) throw err;
      return { code: err.code, message: redact(err.message) };
    }
  }

  async emitRows(rows: OutRow[]): Promise<void> {
    for (const row of rows) {
      this.rows.push(row);
      if (!this.streaming) continue;
      const text = `${JSON.stringify(applySelect(row, this.opts.select))}\n`;
      await writeStream(process.stdout, process.stdout.isTTY ? escapeJsonForTerminal(text) : text);
    }
  }

  async writeBuffered(): Promise<{ outError?: HgiError }> {
    if (this.streaming) return {};
    const selected = applySelect(this.rows, this.opts.select) as unknown[];
    const text =
      this.format === 'jsonl'
        ? selected.map((r) => `${JSON.stringify(r)}\n`).join('')
        : formatValue(selected, this.format, { pretty: Boolean(process.stdout.isTTY) });
    return writeRowsText(text, this.format, this.opts.out);
  }

  summary(): LookupSummary {
    const notFound: string[] = [];
    let matched = 0;
    let ambiguous = 0;
    let failed = 0;
    const firstQuery = new Map<string, string>();
    for (const n of this.opts.names) if (!firstQuery.has(normaliseName(n))) firstQuery.set(normaliseName(n), n);
    for (const [key, result] of this.results) {
      if (!Array.isArray(result)) {
        failed += 1;
        continue;
      }
      if (result.every((r) => r.match === 'none')) notFound.push(redact(firstQuery.get(key) ?? key));
      else matched += 1;
      if (result.some((r) => r.ambiguous)) ambiguous += 1;
    }
    return { names: firstQuery.size, matched, not_found: notFound, ambiguous, failed };
  }

  /** Rows for one input position: the name's rows with this position's spelling as `query`. */
  rowsFor(name: string, result: LookupRow[] | ErrorRow['error']): OutRow[] {
    const query = redact(name);
    if (!Array.isArray(result)) return [{ kind: this.opts.spec.kind, query, error: result }];
    return result.map((r) => ({ ...r, query }));
  }
}

function withProgress(details: Record<string, unknown> | undefined, run: LookupRun, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...details, rows_emitted: run.rows.length, calls_made: run.sent(), ...extra };
}

/** Prints the summary and the credit line on stderr, in that order, after the rows. */
function report(run: LookupRun): void {
  reportLookupSummary(run.summary());
  reportLookupCredit(run.creditCost(), run.sent(), run.cached);
}

export async function runLookup(opts: LookupRunOptions): Promise<void> {
  // Every whole-name input is checked before the first call, so a bad name sends nothing.
  for (const name of new Set(opts.names)) assertValidInput(opts.tool, opts.spec.input(name));
  const format = opts.format ? parseFormat(opts.format) : defaultFormat(Boolean(process.stdout.isTTY));
  const run = new LookupRun(opts, format, format === 'jsonl' && !opts.out);

  try {
    for (const name of opts.names) {
      const key = normaliseName(name);
      let result = run.results.get(key);
      if (result === undefined) {
        result = await run.lookUp(name);
        run.results.set(key, result);
      }
      await run.emitRows(run.rowsFor(name, result));
    }
  } catch (raw) {
    const err = toHgiError(raw);
    let outFailed = false;
    try {
      outFailed = (await run.writeBuffered()).outError !== undefined;
    } catch {
      // stdout is gone; report the original error
    }
    report(run);
    throw new HgiError(err.code, err.message, {
      hint: err.hint,
      details: withProgress(err.details, run, outFailed ? { out_write_failed: true } : {}),
      cause: err,
    });
  }

  let outError: HgiError | undefined;
  try {
    ({ outError } = await run.writeBuffered());
  } finally {
    report(run);
  }
  if (outError) {
    throw new HgiError('local_state_error', `The lookup ran, but its rows could not be written to ${opts.out}: ${outError.message}`, {
      hint: 'The rows were printed to stdout instead.',
      details: { kind: 'write_failed', reason: outError.details?.reason ?? outError.code, tool_ran: true, ...withProgress(undefined, run) },
      cause: outError,
    });
  }
  const failed = [...run.results.values()].filter((r) => !Array.isArray(r)).length;
  if (failed > 0) {
    throw new HgiError('tool_error', `${failed} of ${run.results.size} names could not be looked up; their rows carry the error.`, {
      hint: 'Every other row was printed. Re-run only the names whose rows have an error.',
      details: withProgress({ failed_names: failed }, run),
    });
  }
}
