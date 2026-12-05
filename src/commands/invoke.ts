import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { Option, type Command } from 'commander';
import { protectedDirs } from '../config.js';
import { HgiError, toHgiError } from '../errors.js';
import { readInputFile } from '../output/out-file.js';
import { mcpCacheKey } from './tools.js';
import { toolsCachePath, writeToolsCache } from '../mcp/cache.js';
import { budgetId as ledgerBudgetId, ledgerPath, parseLabel, recordCall } from '../ledger.js';
import { checkBudget, recordSpend, resolveBudgetId, resolveMaxCredits } from '../budget.js';
import { creditCostOf, interpretResult } from '../mcp/result.js';
import { openSession, type McpSession } from '../mcp/session.js';
import type { Credentials } from '../auth/credentials-store.js';
import { retryLimits, type TransportRetryOptions } from '../mcp/transport-fetch.js';
import { verbFor, type McpTool, type Verb } from '../mcp/tools.js';
import { assertValidInput } from '../mcp/validate.js';
import { buildContext, type CommandContext } from './context.js';
import { applySelect } from '../output/select.js';
import { emit, preflightOutput } from './emit.js';
import { preflightBatchFlags, readIds, runBatch } from './batch.js';
import { readStdin, reportCredit, reportRetry } from './io.js';
import { entriesKey } from '../batch/plan.js';
import { assertBatchPageable, assertPageable, preflightPaging, runAllPages, type PagingContext } from './paging.js';
import { resolveRetryOptions, type RetryOptions } from './retry-options.js';
import { sendWithRetry } from './retry.js';

interface InvokeOptions {
  input?: string;
  format?: string;
  select?: string;
  out?: string;
  force?: boolean;
  meta?: boolean;
  label?: string;
  validate: boolean;
  timeout: string;
  maxCredits?: string;
  ids?: string;
  idsColumn?: string;
  batchSize?: string;
  allPages?: boolean;
  maxPages?: string;
  retries?: string;
  retryBudget?: string;
}

/** What the transport gets: only the options that were given, so without them nothing changes. */
export function transportRetryOptions(r: RetryOptions): TransportRetryOptions {
  return {
    ...(r.retries !== null ? { retries: r.retries } : {}),
    ...(r.retryBudgetMs !== null ? { retryBudgetMs: r.retryBudgetMs } : {}),
    onRetry: reportRetry,
  };
}

/** `governance_unavailable` re-sends: on `hgi call` (and lookup) only, and only when retries are set. */
export function governanceFor(verb: Verb, retryOptions: RetryOptions, transport: TransportRetryOptions): { retries: number; budgetMs: number } {
  return { retries: verb === 'call' ? (retryOptions.retries ?? 0) : 0, budgetMs: retryLimits(transport).budgetMs };
}

/** A fresh `tools/list` (never the cache), written back to the tools cache for `hgi tools list`. */
export async function freshToolList(session: McpSession, ctx: CommandContext, creds: Credentials): Promise<McpTool[]> {
  const tools = await session.listTools();
  writeToolsCache(toolsCachePath(...mcpCacheKey(ctx.base, creds)), {
    fetched_at: Date.now(),
    mcp_version: session.state.mcpVersion,
    server: session.serverInfo,
    tools,
  });
  return tools;
}

/**
 * Records one result in the credit ledger. Called before interpreting (which throws on isError) and before any
 * output, so an isError result, a failed --out or a broken stdout still leaves the row. Never fails the call.
 */
export function ledgerRecorder(
  ctx: CommandContext,
  session: McpSession,
  ledger: string | null,
  verb: Verb,
  toolName: string,
  label: string | null,
): (result: CallToolResult) => Promise<void> {
  return (result) =>
    recordCall(ledger, {
      v: 1,
      ts: new Date().toISOString(),
      host: new URL(ctx.base).host,
      verb,
      tool: toolName,
      label,
      credit_cost: creditCostOf(result),
      budget_id: ledgerBudgetId(),
      mcp_version: session.state.mcpVersion,
      status: result.isError ? 'tool_error' : 'ok',
    });
}

export function parseTimeoutMs(raw: string): number {
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new HgiError('invalid_input', '--timeout must be a positive number of seconds.', {
      details: { reason: 'bad_timeout' },
    });
  }
  return seconds * 1000;
}

export async function readInput(raw: string | undefined): Promise<Record<string, unknown>> {
  if (raw === undefined) return {};
  let text = raw;
  if (raw === '-') text = await readStdin();
  else if (raw.startsWith('@')) text = readInputFile(raw.slice(1), protectedDirs());
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HgiError('invalid_input', '--input is not valid JSON.', {
      hint: 'Pass a JSON object, e.g. --input \'{"domain":"example.com"}\'. Use @file or - to read from a file or stdin.',
      details: { reason: 'invalid_json' },
    });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new HgiError('invalid_input', '--input must be a JSON object.', { details: { reason: 'input_not_object' } });
  }
  return parsed as Record<string, unknown>;
}

function suggest(name: string, tools: McpTool[]): string[] {
  const needle = name.toLowerCase();
  return tools
    .map((t) => t.name)
    .filter((n) => n.toLowerCase().includes(needle) || needle.includes(n.toLowerCase()))
    .slice(0, 5);
}

export function assertVerb(requested: Verb, tool: McpTool): void {
  const expected = verbFor(tool);
  if (requested === expected) return;
  const why =
    expected === 'run'
      ? 'it changes state or starts work (or does not declare itself read-only)'
      : 'it is read-only';
  throw new HgiError('wrong_verb', `${tool.name} must be run with \`hgi ${expected}\`: ${why}.`, {
    hint: `Use: hgi ${expected} ${tool.name} --input '<json>'. Nothing was sent.`,
    details: { tool: tool.name, expected_verb: expected, requested_verb: requested },
  });
}

/** The tool ran, but its spend could not be recorded: print the result to stdout (never only to --out), then exit 12. */
async function failAfterBudgetWrite(
  cause: HgiError,
  value: unknown,
  opts: InvokeOptions,
  creditCost: number | null,
  extraDetails: Record<string, unknown> = {},
): Promise<never> {
  try {
    await emit(value, { format: opts.format });
  } catch {
    // stdout is gone too; the tool still ran, so keep the error below
  } finally {
    reportCredit(creditCost);
  }
  throw new HgiError('local_state_error', `The tool ran, but ${cause.message.replace(/^Could not/, 'hgi could not')}`, {
    hint: 'The tool already ran and was billed; its result was printed to stdout. Do NOT re-run it. Check the budget with `hgi budget status`.',
    details: { kind: 'budget_write_failed', tool_ran: true, ...extraDetails },
    cause,
  });
}

/** Writes a result to `--out` or stdout. If `--out` fails after the tool ran, prints to stdout and exits 12 `tool_ran`. */
async function emitResult(value: unknown, verb: Verb, opts: InvokeOptions, creditCost: number | null): Promise<void> {
  try {
    await emit(value, { format: opts.format, out: opts.out, force: opts.force, allowForce: verb === 'run' });
  } catch (err) {
    if (!opts.out) throw err;
    const cause = toHgiError(err);
    try {
      await emit(value, { format: opts.format });
    } catch {
      // stdout is gone too; the tool still ran, so keep the error below
    }
    throw new HgiError('local_state_error', `The tool ran, but its result could not be written to ${opts.out}: ${cause.message}`, {
      hint: 'The tool already ran and was billed; its result was printed to stdout instead. Do NOT re-run it.',
      details: { kind: 'write_failed', reason: cause.details?.reason ?? cause.code, tool_ran: true },
      cause: err,
    });
  } finally {
    reportCredit(creditCost);
  }
}

/**
 * `hgi call --all-pages`: fetches every page and prints the merged result like a single result. After a later-page
 * failure, the merged result so far is printed where a full one would go, then the failing call's error is thrown
 * with `partial_result` and `pages_fetched`.
 */
async function runPaged(ctx: PagingContext, verb: Verb, opts: InvokeOptions, mcpVersion: () => string | null): Promise<void> {
  const paged = await runAllPages(ctx);
  if (paged.pageOneBudgetFailure && paged.failure) {
    // Page 1 ran but its spend was not recorded: the single-call contract, byte for byte.
    const one = applySelect(paged.value, opts.select);
    const value = opts.meta ? { result: one, credit_cost: paged.creditCost, mcp_version: mcpVersion() } : one;
    await failAfterBudgetWrite(paged.failure, value, opts, paged.creditCost);
  }
  const selected = applySelect(paged.value, opts.select);
  const value = opts.meta
    ? {
        result: selected,
        credit_cost: paged.creditCost,
        mcp_version: mcpVersion(),
        pages_fetched: paged.callsMade,
        retries: paged.retries,
        calls_without_cost: paged.callsWithoutCost,
      }
    : selected;
  const failure = paged.failure;
  if (!failure) {
    await emitResult(value, verb, opts, paged.creditCost);
    return;
  }
  const partial = { partial_result: true, pages_fetched: paged.callsMade };
  if (failure.code === 'local_state_error' && failure.details?.kind === 'budget_write_failed') {
    await failAfterBudgetWrite(failure, value, opts, paged.creditCost, partial);
  }
  let outFailed = false;
  try {
    await emit(value, { format: opts.format, out: opts.out, force: opts.force, allowForce: verb === 'run' });
  } catch {
    if (opts.out) {
      outFailed = true;
      try {
        await emit(value, { format: opts.format });
      } catch {
        // stdout is gone too; the original error below still says what happened
      }
    }
  } finally {
    reportCredit(paged.creditCost);
  }
  const resultWent = outFailed || !opts.out ? 'stdout' : opts.out;
  throw new HgiError(failure.code, failure.message, {
    hint: `${failure.hint ? `${failure.hint} ` : ''}The pages fetched so far were written to ${resultWent}, with the unfinished parts marked truncated. Do NOT re-run the pages already fetched; they were billed.`,
    details: { ...failure.details, ...partial, ...(outFailed ? { out_write_failed: true } : {}) },
    cause: failure,
  });
}

async function runInvoke(verb: Verb, toolName: string, opts: InvokeOptions, cmd: Command): Promise<void> {
  const batchSize = preflightBatchFlags(opts);
  const input = await readInput(opts.input);
  const maxPages = verb === 'call' ? preflightPaging(opts, input) : null;
  preflightOutput({ format: opts.format, select: opts.select, out: opts.out, force: opts.force, allowForce: verb === 'run' });
  const timeoutMs = parseTimeoutMs(opts.timeout);
  const retryOptions = resolveRetryOptions({ retries: opts.retries, retryBudget: opts.retryBudget });
  const transportRetry = transportRetryOptions(retryOptions);
  // `governance_unavailable` is re-sent on `hgi call` only, and only when retries are set.
  const governance = governanceFor(verb, retryOptions, transportRetry);
  const label = parseLabel(opts.label);
  const ledger = ledgerPath();
  const ids = opts.ids === undefined ? undefined : await readIds({ ...opts, ids: opts.ids }, input);
  // The run cap applies to `hgi call` only. It is checked before credentials are read or anything is sent.
  const maxCredits = verb === 'call' ? resolveMaxCredits(opts.maxCredits) : null;
  const budgetId = maxCredits === null ? null : resolveBudgetId();
  if (budgetId !== null && maxCredits !== null) await checkBudget(budgetId, maxCredits);
  const ctx = buildContext(cmd);
  const creds = ctx.tokens.loadCredentials();
  const session = await openSession(ctx, { timeoutMs, retry: transportRetry });
  const recordUsage = ledgerRecorder(ctx, session, ledger, verb, toolName, label);
  try {
    const tools = await freshToolList(session, ctx, creds);
    const tool = tools.find((t) => t.name === toolName);
    if (!tool) {
      const near = suggest(toolName, tools);
      throw new HgiError('invalid_input', `Unknown tool "${toolName}".`, {
        hint: near.length ? `Did you mean: ${near.join(', ')}? Run \`hgi tools list\` for everything available.` : 'Run `hgi tools list` for everything available.',
        details: { reason: 'unknown_tool', tool: toolName, ...(near.length ? { suggestions: near } : {}) },
      });
    }
    assertVerb(verb, tool);
    if (ids) {
      // With --all-pages, refused (exit 2) before the batches are checked and before anything is sent.
      const paging = maxPages === null ? undefined : { spec: assertBatchPageable(tool, entriesKey(tool)), maxPages };
      await runBatch(session, tool, input, ids, {
        batchSize,
        format: opts.format,
        select: opts.select,
        out: opts.out,
        meta: opts.meta,
        validate: opts.validate,
        budget: budgetId !== null && maxCredits !== null ? { id: budgetId, max: maxCredits } : undefined,
        onResult: recordUsage,
        governance,
        paging,
      });
      return;
    }
    if (maxPages !== null) {
      const spec = assertPageable(tool);
      if (opts.validate) assertValidInput(tool, input);
      await runPaged(
        {
          session,
          tool,
          input,
          spec,
          maxPages,
          validate: opts.validate,
          budget: budgetId !== null && maxCredits !== null ? { id: budgetId, max: maxCredits } : undefined,
          onResult: recordUsage,
          governance,
        },
        verb,
        opts,
        () => session.state.mcpVersion,
      );
      return;
    }
    if (opts.validate) assertValidInput(tool, input);

    const capped = budgetId !== null && maxCredits !== null ? { id: budgetId, max: maxCredits } : null;
    const { result, attempts, budgetFailure } = await sendWithRetry(session, toolName, input, {
      ...governance,
      // Every attempt that came back: one ledger row, and its spend under a run cap.
      record: async (r) => {
        await recordUsage(r);
        if (!capped) return null;
        try {
          await recordSpend(capped.id, capped.max, creditCostOf(r));
          return null;
        } catch (err) {
          return toHgiError(err);
        }
      },
      beforeResend: capped ? async () => void (await checkBudget(capped.id, capped.max)) : undefined,
      report: reportRetry,
    });
    let outcome: ReturnType<typeof interpretResult>;
    try {
      outcome = interpretResult(result, toolName);
    } catch (err) {
      // A server refusal stays the error the caller acts on; a failed budget write is only flagged on it.
      const retried = governance.retries > 0 && err instanceof HgiError && err.code === 'governance_unavailable';
      if ((budgetFailure || retried) && err instanceof HgiError) {
        const extra = { ...(budgetFailure ? { budget_write_failed: true } : {}), ...(retried ? { attempts } : {}) };
        throw new HgiError(err.code, err.message, { hint: err.hint, details: { ...err.details, ...extra }, cause: err });
      }
      throw err;
    }
    const selected = applySelect(outcome.value, opts.select);
    const value = opts.meta
      ? { result: selected, credit_cost: outcome.creditCost, mcp_version: session.state.mcpVersion, attempts }
      : selected;
    if (budgetFailure) await failAfterBudgetWrite(budgetFailure, value, opts, outcome.creditCost);
    await emitResult(value, verb, opts, outcome.creditCost);
  } finally {
    await session.close();
  }
}

export function registerInvokeCommands(program: Command): void {
  const describeVerb: Record<Verb, string> = {
    call: 'Run a read-only tool (lookups). Fails for tools that change state.',
    run: 'Run a tool that changes state or starts work. Fails for read-only tools.',
  };
  for (const verb of ['call', 'run'] as const) {
    const cmd = program
      .command(`${verb} <tool>`)
      .description(describeVerb[verb])
      .option('--input <json>', 'tool arguments as a JSON object; @file or - reads a file or stdin')
      .option('-f, --format <format>', 'json|jsonl|csv|yaml|table')
      .option('--select <fields>', 'keep only these comma-separated fields (dotted paths allowed)')
      .option('--out <file>', 'write the result to a new file instead of stdout')
      .option('--force', verb === 'run' ? 'overwrite an existing --out file' : 'not available on call')
      .option('--meta', `print {result, credit_cost, mcp_version, attempts} instead of the bare result${verb === 'call' ? ' (with --all-pages: pages_fetched and retries instead of attempts)' : ''}`)
      .option('--label <label>', 'tag this call in the local credit ledger (see `hgi usage --by label`)')
      .option('--timeout <seconds>', 'per-request timeout (each attempt; retry waits are extra)', '120')
      .option('--retries <n>', 'retry rate limits and outages up to n times each, 0-20; 0 turns every retry off (also $HGI_RETRIES)')
      .option('--retry-budget <seconds>', 'most seconds one request may spend waiting between retries, at most 3600 (also $HGI_RETRY_BUDGET; default 600 with retries, else 60)')
      .addOption(new Option('--no-validate', 'skip client-side schema validation (let the server judge the input)').hideHelp());
    if (verb === 'call') {
      cmd
        .option('--ids <source>', 'batch over HG ids or domains, one per line: @file or - (stdin); prints one row per line')
        .option('--ids-column <name>', 'with --ids, read the file as CSV with a header row and take ids from this column')
        .option('--batch-size <n>', "with --ids, send fewer ids per call than the tool's limit")
        .option('--max-credits <n>', 'stop this run once it has spent n credits (also $HGI_MAX_CREDITS; the flag wins)')
        .option(
          '--all-pages',
          'fetch every page of an offset-paged tool and print one merged result; each extra page is a separate, billed call (batch tools: one call per company)',
        )
        .option('--max-pages <n>', 'with --all-pages, fetch at most n pages per page object, page 1 included (default 10)')
        .addHelpText(
          'after',
          [
            '',
            'Run cap (client-side, on top of the server limits):',
            '  --max-credits <n> / HGI_MAX_CREDITS  refuse the call, sending nothing (exit 13), once this run has spent n credits',
            '  HGI_BUDGET_ID                        the run to count against (default: the parent process id, so one shell or script)',
            '  `hgi budget status` shows the spend; `hgi budget reset` starts it over.',
            '  With --ids, every batch call (and, with --all-pages, every follow-up page) is checked and counted.',
            '',
            'Paging (--all-pages):',
            '  Only tools whose schemas show an integer "offset" input and a rows array with has_more or a total.',
            '  Pages are fetched one at a time. Each extra page is a separate, billed call; for batch tools',
            '  (hg_ids/domains), follow-ups go one call per company. Paging stops on has_more: false, an empty or',
            '  short page, the total reached, or --max-pages (default 10). A stopped-early part says',
            '  truncated: true and truncated_reason. A later-page failure prints the pages so far, then exits',
            "  with that failure's code and details.partial_result: true. The run cap is checked before every page.",
            '  With --ids: each batch is sent as --ids sends it, then every unfinished company is paged on its own',
            "  (--max-pages per company); each row's result is that company's merged entry. A tool error on a",
            '  follow-up truncates only that row (exit 3 at the end); any other failure stops the run.',
          ].join('\n'),
        );
    }
    cmd.addHelpText(
      'after',
      [
        '',
        'Retries (only failures before the tool runs; never a call that may have run):',
        '  hgi retries a 429, the server shedding load (503) and a connection that was never established, and prints',
        '  one line on stderr before each wait. --retries n allows n of each; --retry-budget caps the waiting per request.',
        verb === 'call'
          ? '  With --retries, `hgi call` also re-sends a governance_unavailable refusal (the server could not check the budget).'
          : '  `hgi run` never re-sends governance_unavailable: it exits 7 with retryable: true and you decide.',
        '  The flags win over HGI_RETRIES / HGI_RETRY_BUDGET.',
      ].join('\n'),
    );
    cmd.action((tool: string, opts: InvokeOptions, c: Command) => runInvoke(verb, tool, opts, c));
  }
}
