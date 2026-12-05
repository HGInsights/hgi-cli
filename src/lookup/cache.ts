import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { writePrivateFile } from '../auth/credentials-store.js';
import { cacheDir } from '../config.js';
import { debug } from '../debug.js';
import { sanitizeMcpVersion } from '../ledger.js';
import { cacheScope } from '../mcp/cache.js';
import { candidate, MAX_CANDIDATES, type Candidate } from './kinds.js';

/** One lookup cache entry lives this long. */
export const LOOKUP_CACHE_TTL_MS = 24 * 60 * 60_000;

export interface LookupCacheEntry {
  fetched_at: number;
  mcp_version: string | null;
  candidates: Candidate[];
}

/** `cacheDir()/lookup/<host>-<org>-<userHash>`: one directory per server, org and user. */
export function lookupCacheDir(base: string, orgSlug: string, userId: string): string {
  return path.join(cacheDir(), 'lookup', cacheScope(base, orgSlug, userId));
}

/** JSON with object keys sorted at every level, so equal inputs always hash the same. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** The entry for one `tools/call`: a hash of the tool name and its input, so no server-supplied name is in a path. */
export function lookupCacheFile(dir: string, tool: string, input: Record<string, unknown>): string {
  const hash = createHash('sha256').update(canonicalJson([tool, input])).digest('hex').slice(0, 16);
  return path.join(dir, `${hash}.json`);
}

/** The entry, or null when it is missing, expired, from the future, unreadable or malformed: a miss, never an error. */
export function readLookupCache(file: string, now = Date.now()): LookupCacheEntry | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<LookupCacheEntry>;
    if (typeof parsed.fetched_at !== 'number' || !Array.isArray(parsed.candidates)) return null;
    const age = now - parsed.fetched_at;
    if (!(age >= 0 && age <= LOOKUP_CACHE_TTL_MS)) return null;
    if (parsed.candidates.length > MAX_CANDIDATES) return null;
    const candidates: Candidate[] = [];
    for (const raw of parsed.candidates as unknown[]) {
      const c = raw as Partial<Candidate> | null;
      const valid = c && typeof c === 'object' ? candidate(c.name, c.id, c.parent, undefined) : null;
      if (!valid) return null;
      if (c?.path !== undefined) {
        if (typeof c.path !== 'string' || c.path.length > 2000) return null;
        valid.path = c.path;
      }
      candidates.push(valid);
    }
    return { fetched_at: parsed.fetched_at, mcp_version: sanitizeMcpVersion(parsed.mcp_version), candidates };
  } catch {
    return null;
  }
}

/** Writes an entry (0600). A failed write is only logged with --debug: the lookup itself succeeded. */
export function writeLookupCache(file: string, entry: LookupCacheEntry): void {
  try {
    const safe: LookupCacheEntry = { fetched_at: entry.fetched_at, mcp_version: sanitizeMcpVersion(entry.mcp_version), candidates: entry.candidates };
    writePrivateFile(file, JSON.stringify(safe));
  } catch (err) {
    debug('could not write lookup cache', err);
  }
}
