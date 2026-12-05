import { HgiError } from '../errors.js';
import { FIELD_KINDS, type LookupKind } from './kinds.js';

/** Keys with the most segments first, so `naics_codes.codes` wins over a shorter key. */
const KEYS = [...FIELD_KINDS]
  .map(([key, kind]) => ({ parts: key.split('.'), key, kind }))
  .sort((a, b) => b.parts.length - a.parts.length || b.key.length - a.key.length);

/** Splits an ajv instancePath (a JSON pointer) into segments, unescaped, with array indexes dropped. */
export function pointerSegments(pointer: string): string[] {
  return pointer
    .split('/')
    .filter(Boolean)
    .map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'))
    .filter((s) => !/^\d+$/.test(s));
}

/** The kind whose ids the field at this path takes: a key matches when it equals the path's last segments. */
export function lookupKindForPath(segments: string[]): LookupKind | null {
  const path = segments.filter((s) => !/^\d+$/.test(s));
  for (const { parts, kind } of KEYS) {
    if (parts.length > path.length) continue;
    const tail = path.slice(path.length - parts.length);
    if (tail.every((s, i) => s === parts[i])) return kind;
  }
  return null;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const MESSAGE_KEYS = KEYS.map(({ key, kind }) => ({ kind, re: new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(key)}(?![A-Za-z0-9_])`) }));

/** The kind of the first mapped field named in an error message: whole word, case-sensitive, longest key first. */
export function lookupKindInMessage(text: string): LookupKind | null {
  for (const { kind, re } of MESSAGE_KEYS) if (re.test(text)) return kind;
  return null;
}

export function lookupHint(kind: LookupKind): string {
  return `Look up valid values with: hgi lookup ${kind} "<name>"`;
}

/** The same error with `details.lookup_kind` and the lookup hint first; code and exit code unchanged. */
export function withLookupHint(err: HgiError, kind: LookupKind | null): HgiError {
  if (kind === null) return err;
  const hint = err.hint ? `${lookupHint(kind)}. ${err.hint}` : lookupHint(kind);
  return new HgiError(err.code, err.message, { hint, details: { ...err.details, lookup_kind: kind }, cause: err.cause });
}
