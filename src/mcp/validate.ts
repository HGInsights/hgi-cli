import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { debug } from '../debug.js';
import { HgiError } from '../errors.js';
import { lookupKindForPath, pointerSegments, withLookupHint } from '../lookup/hint.js';
import type { LookupKind } from '../lookup/kinds.js';
import type { McpTool } from './tools.js';

const ajv = new Ajv2020.default({ strict: false, allErrors: true, allowUnionTypes: true });
(addFormats as unknown as { default: (a: unknown) => void }).default(ajv);

export interface InputIssue {
  path: string;
  message: string;
}

interface DetailedIssue extends InputIssue {
  /** The ajv instance path as segments, with the missing or extra property appended. */
  segments: string[];
}

function validateInputDetailed(tool: McpTool, input: unknown): DetailedIssue[] {
  const { $schema: _ignored, ...schema } = tool.inputSchema as Record<string, unknown>;
  void _ignored;
  let validate: ReturnType<typeof ajv.compile>;
  try {
    validate = ajv.compile(schema);
  } catch (err) {
    debug('skipping client-side validation; schema did not compile', (err as Error).message);
    return [];
  }
  if (validate(input)) return [];
  return (validate.errors ?? []).map((e) => {
    const params = (e.params ?? {}) as { missingProperty?: unknown; additionalProperty?: unknown };
    const extra = typeof params.missingProperty === 'string' ? params.missingProperty : typeof params.additionalProperty === 'string' ? params.additionalProperty : null;
    const segments = pointerSegments(e.instancePath);
    return {
      path: e.instancePath || '/',
      message: e.message ?? 'invalid',
      segments: extra === null ? segments : [...segments, extra],
    };
  });
}

export function validateInput(tool: McpTool, input: unknown): InputIssue[] {
  return validateInputDetailed(tool, input).map(({ path, message }) => ({ path, message }));
}

/** The kind of the first failing field that a lookup can fill, if any. */
function lookupKindOf(issues: DetailedIssue[]): LookupKind | null {
  for (const issue of issues) {
    const kind = lookupKindForPath(issue.segments);
    if (kind) return kind;
  }
  return null;
}

export function assertValidInput(tool: McpTool, input: unknown): void {
  const detailed = validateInputDetailed(tool, input);
  if (detailed.length === 0) return;
  const issues = detailed.map(({ path, message }) => ({ path, message }));
  const first = issues[0];
  const err = new HgiError('invalid_input', `Input for ${tool.name} is invalid: ${first?.path} ${first?.message}.`, {
    hint: 'See `hgi tools list --json` for the tool schema.',
    details: { reason: 'schema', errors: issues.slice(0, 20) },
  });
  throw withLookupHint(err, lookupKindOf(detailed));
}
