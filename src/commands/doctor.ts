import type { Command } from 'commander';
import { resolveBaseUrl, VERSION } from '../config.js';
import { setDebug } from '../debug.js';
import { baseUrlSource, runChecks, type CheckResult } from '../doctor/checks.js';
import { detectInstallMethod, runningAsBinary } from '../doctor/install-method.js';
import { HgiError } from '../errors.js';
import { setDefaultTimeoutMs } from '../http.js';
import { defaultFormat, parseFormat } from '../output/format.js';
import { redactDeep } from '../redact.js';
import { emit, preflightOutput } from './emit.js';
import { parseTimeoutMs } from './invoke.js';

export interface DoctorReport {
  schema: 1;
  ok: boolean;
  hgi_version: string;
  checks: CheckResult[];
}

export function registerDoctorCommands(program: Command): void {
  program
    .command('doctor')
    .description('Check the setup (Node, server, proxy, TLS, sign-in, agent skill) and say how to fix it; free, sends no MCP request')
    .option('--json', 'shorthand for -f json')
    .option('-f, --format <format>', 'json|jsonl|csv|yaml|table')
    .option('--timeout <seconds>', 'per-request timeout', '15')
    .action(async (opts: { json?: boolean; format?: string; timeout: string }, cmd: Command) => {
      const requested = opts.json ? 'json' : opts.format;
      preflightOutput({ format: requested });
      const timeoutMs = parseTimeoutMs(opts.timeout);
      const globals = cmd.optsWithGlobals<{ baseUrl?: string; debug?: boolean }>();
      setDebug(Boolean(globals.debug) || process.env.HGI_DEBUG === '1');
      const base = resolveBaseUrl(globals.baseUrl ?? process.env.HGI_BASE_URL);
      setDefaultTimeoutMs(timeoutMs);

      const isBinary = await runningAsBinary();
      const installMethod = detectInstallMethod({
        isSea: isBinary,
        execPath: process.execPath,
        scriptPath: process.argv[1],
        homebrewPrefix: process.env.HOMEBREW_PREFIX,
      });
      const checks = await runChecks({
        base,
        source: baseUrlSource(globals.baseUrl, process.env.HGI_BASE_URL),
        timeoutMs,
        isBinary,
        installMethod,
        env: process.env,
      });
      const report: DoctorReport = redactDeep({ schema: 1, ok: !checks.some((c) => c.status === 'fail'), hgi_version: VERSION, checks });

      const format = requested ? parseFormat(requested) : defaultFormat(Boolean(process.stdout.isTTY));
      const value =
        format === 'table' || format === 'csv'
          ? report.checks.map((c) => ({ check: c.id, status: c.status, summary: c.summary, fix: c.fix ?? '' }))
          : report;
      await emit(value, { format });

      const failed = report.checks.filter((c) => c.status === 'fail');
      if (failed.length > 0) {
        throw new HgiError('doctor_check_failed', `${failed.length} doctor check(s) failed: ${failed.map((c) => c.id).join(', ')}.`, {
          hint: 'The report on stdout gives each failed check and its fix.',
          details: { failed_checks: failed.map((c) => ({ id: c.id, code: c.code ?? 'internal_error' })) },
        });
      }
    });
}
