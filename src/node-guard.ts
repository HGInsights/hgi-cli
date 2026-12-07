// The startup Node-version check. `src/bin.ts` bundles this file and nothing else, so it must stay free of
// imports and of syntax an old Node cannot parse (test/e2e/bin-guard.test.ts parses the built entry as ES2022).
// Keep the exit code and error code in step with `src/errors.ts` (test/unit/node-guard.test.ts checks).

/** The oldest Node the npm package runs on; matches `engines.node` in package.json. */
export const REQUIRED_NODE = '22.19.0';

const UNSUPPORTED_EXIT = 15;

function parts(version: string): number[] {
  const cleaned = version.trim().replace(/^v/, '').split('-')[0] || '';
  const out: number[] = [];
  const raw = cleaned.split('.');
  for (let i = 0; i < 3; i += 1) {
    const n = Number(raw[i] || '0');
    out.push(isFinite(n) ? n : 0);
  }
  return out;
}

/** True when `version` (with or without a leading `v`) is at least `required`. */
export function isSupportedNode(version: string, required?: string): boolean {
  const have = parts(version);
  const need = parts(required || REQUIRED_NODE);
  for (let i = 0; i < 3; i += 1) {
    if ((have[i] as number) > (need[i] as number)) return true;
    if ((have[i] as number) < (need[i] as number)) return false;
  }
  return true;
}

export interface UnsupportedBody {
  schema: 1;
  error: {
    code: 'unsupported_runtime';
    exit_code: number;
    message: string;
    hint: string;
    details: { node_version: string; required: string };
  };
}

export const UNSUPPORTED_HINT =
  'Upgrade Node to 22.19 or newer, or install the Homebrew formula or the standalone binary, which bundle their own Node.';

export function unsupportedRuntimeBody(nodeVersion: string): UnsupportedBody {
  return {
    schema: 1,
    error: {
      code: 'unsupported_runtime',
      exit_code: UNSUPPORTED_EXIT,
      message: 'hgi needs Node ' + REQUIRED_NODE + ' or newer; this is Node ' + nodeVersion + '.',
      hint: UNSUPPORTED_HINT,
      details: { node_version: nodeVersion, required: REQUIRED_NODE },
    },
  };
}

/** The error as `main()` would print it: one JSON line, or `hgi: <message>` and the hint for a terminal. */
export function renderUnsupported(nodeVersion: string, asJson: boolean): string {
  const body = unsupportedRuntimeBody(nodeVersion);
  if (asJson) return JSON.stringify(body) + '\n';
  return 'hgi: ' + body.error.message + '\n  ' + body.error.hint + '\n';
}

export { UNSUPPORTED_EXIT };
