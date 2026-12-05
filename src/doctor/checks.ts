import { X509Certificate } from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import { discover, getUserinfo, type AsMetadata } from '../auth/oauth-client.js';
import { inspectCredentials, readCredentials, type Inspection } from '../auth/credentials-store.js';
import { TokenManager } from '../auth/token-manager.js';
import { createAuthedFetch } from '../authed-fetch.js';
import { defaultSkillsDir } from '../commands/skill.js';
import { credentialsPath, VERSION } from '../config.js';
import { HgiError, classifyNetworkError, toHgiError, type ErrorCode } from '../errors.js';
import { SKILL_MD } from '../generated/skill-md.js';
import { httpRequest, proxyFor } from '../http.js';
import { isSupportedNode } from '../node-guard.js';
import { redact } from '../redact.js';
import type { InstallMethod } from './install-method.js';

export const CHECK_IDS = ['version', 'node', 'server_url', 'proxy', 'ca_certs', 'dns', 'reach', 'oauth_metadata', 'sign_in', 'skill'] as const;
export type CheckId = (typeof CHECK_IDS)[number];
export type CheckStatus = 'pass' | 'warn' | 'fail' | 'skip';

export interface CheckResult {
  id: CheckId;
  status: CheckStatus;
  summary: string;
  fix?: string;
  code?: ErrorCode;
  details?: Record<string, unknown>;
}

export type BaseUrlSource = 'flag' | 'env' | 'default';

export interface DoctorInput {
  base: string;
  source: BaseUrlSource;
  timeoutMs: number;
  isBinary: boolean;
  installMethod: InstallMethod;
  env: NodeJS.ProcessEnv;
}

const NETWORK_FIX = 'Check your network connection and HGI_BASE_URL.';
const OAUTH_FIX = 'Check that HGI_BASE_URL points at the HG Insights server (https://phoenix.hginsights.com).';
const SIGN_IN_FIX = 'Run `hgi auth login`.';
const PROXY_VARS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy'] as const;

/** Where the server URL came from, mirroring `buildContext()`: the flag wins, then a non-blank `HGI_BASE_URL`. */
export function baseUrlSource(flag: string | undefined, envValue: string | undefined): BaseUrlSource {
  if (flag !== undefined) return 'flag';
  if ((envValue ?? '').trim()) return 'env';
  return 'default';
}

function failFrom(id: CheckId, err: unknown, fallbackFix: string): CheckResult {
  const e = toHgiError(err);
  return {
    id,
    status: 'fail',
    code: e.code,
    summary: e.message,
    fix: e.hint ?? fallbackFix,
    ...(e.details && Object.keys(e.details).length ? { details: e.details } : {}),
  };
}

function skip(id: CheckId, summary: string, fix: string): CheckResult {
  return { id, status: 'skip', summary, fix };
}

/** Runs `fn`; any unexpected throw becomes this check's `fail` instead of ending the report. */
async function guarded(id: CheckId, fn: () => CheckResult | Promise<CheckResult>): Promise<CheckResult> {
  try {
    return await fn();
  } catch (err) {
    return failFrom(id, err, 'This is a bug in hgi. Re-run with --debug and report it.');
  }
}

function checkVersion(input: DoctorInput): CheckResult {
  return {
    id: 'version',
    status: 'pass',
    summary: `hgi ${VERSION}, installed as ${input.installMethod}`,
    details: { version: VERSION, install_method: input.installMethod },
  };
}

function checkNode(input: DoctorInput): CheckResult {
  const version = process.versions.node;
  if (input.isBinary) {
    return { ...skip('node', `The binary bundles its own Node (${version}).`, 'Nothing to do: the binary does not use the system Node.'), details: { node_version: version } };
  }
  if (isSupportedNode(version)) {
    return { id: 'node', status: 'pass', summary: `Node ${version}`, details: { node_version: version } };
  }
  return {
    id: 'node',
    status: 'fail',
    code: 'unsupported_runtime',
    summary: `Node ${version} is older than 22.19.0.`,
    fix: 'Upgrade Node to 22.19 or newer, or install the Homebrew formula or the standalone binary.',
    details: { node_version: version, required: '22.19.0' },
  };
}

function checkServerUrl(input: DoctorInput): CheckResult {
  const from = { flag: '--base-url', env: 'HGI_BASE_URL', default: 'the default' }[input.source];
  return { id: 'server_url', status: 'pass', summary: `${input.base} (from ${from})`, details: { url: input.base, source: input.source } };
}

function checkProxy(input: DoctorInput): CheckResult {
  const variables: Record<string, string> = {};
  for (const name of PROXY_VARS) {
    const value = input.env[name];
    if (value !== undefined) variables[name] = redact(value);
  }
  const via = proxyFor(input.base, input.env);
  const host = new URL(input.base).host;
  const summary = via ? `Requests to ${host} go through the proxy ${redact(via)}.` : `No proxy applies to ${host}.`;
  return { id: 'proxy', status: 'pass', summary, details: { variables, proxy: via ? redact(via) : null } };
}

const PEM_BLOCK = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;
const CA_FIX = 'Point NODE_EXTRA_CA_CERTS at a readable PEM file holding your proxy or company CA certificates.';

function checkCaCerts(input: DoctorInput): CheckResult {
  const file = input.env.NODE_EXTRA_CA_CERTS;
  if (!file) return skip('ca_certs', 'NODE_EXTRA_CA_CERTS is not set.', 'Nothing to do, unless a proxy re-signs HTTPS traffic: then set NODE_EXTRA_CA_CERTS to its CA bundle.');
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    const reason = (err as NodeJS.ErrnoException).code ?? 'read_failed';
    return { id: 'ca_certs', status: 'warn', summary: `NODE_EXTRA_CA_CERTS points at ${file}, which cannot be read (${reason}).`, fix: CA_FIX, details: { path: file, reason } };
  }
  const blocks = text.match(PEM_BLOCK) ?? [];
  let valid = 0;
  for (const block of blocks) {
    try {
      new X509Certificate(block);
      valid += 1;
    } catch {
      // counted as invalid below
    }
  }
  const invalid = blocks.length - valid;
  const details = { path: file, certificates: valid, invalid };
  if (blocks.length === 0) {
    return { id: 'ca_certs', status: 'warn', summary: `${file} holds no PEM certificates.`, fix: CA_FIX, details };
  }
  if (invalid > 0) {
    return { id: 'ca_certs', status: 'warn', summary: `${file} holds ${invalid} malformed certificate block(s) and ${valid} valid one(s).`, fix: CA_FIX, details };
  }
  return { id: 'ca_certs', status: 'pass', summary: `${file} holds ${valid} certificate(s).`, details };
}

async function lookupWithTimeout(host: string, timeoutMs: number): Promise<string> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`DNS lookup of ${host} timed out`), { name: 'TimeoutError' })), timeoutMs);
    timer.unref();
  });
  try {
    const found = await Promise.race([dns.promises.lookup(host), timeout]);
    return found.address;
  } finally {
    clearTimeout(timer);
  }
}

async function checkDns(input: DoctorInput): Promise<CheckResult> {
  const host = new URL(input.base).hostname;
  if (proxyFor(input.base, input.env)) return skip('dns', `${host} is resolved by the proxy.`, 'Nothing to do: the proxy resolves the server name.');
  try {
    const address = await lookupWithTimeout(host.replace(/^\[|\]$/g, ''), input.timeoutMs);
    return { id: 'dns', status: 'pass', summary: `${host} resolves to ${address}.`, details: { host, address } };
  } catch (err) {
    const classified = classifyNetworkError(err, host);
    if (classified) return failFrom('dns', classified, NETWORK_FIX);
    return failFrom('dns', new HgiError('server_unreachable', `Could not resolve ${host}.`, { details: { cause: (err as { code?: string }).code } }), NETWORK_FIX);
  }
}

async function checkReach(input: DoctorInput): Promise<CheckResult> {
  const host = new URL(input.base).host;
  let status: number;
  try {
    const res = await httpRequest(`${input.base}/`, {}, { timeoutMs: input.timeoutMs, context: host });
    status = res.status;
    // Only the status matters: a large or endless body is never read.
    await res.body?.cancel().catch(() => undefined);
  } catch (err) {
    const redirect = err instanceof HgiError ? err.details?.status : undefined;
    if (typeof redirect !== 'number' || redirect < 300 || redirect >= 400) return failFrom('reach', err, NETWORK_FIX);
    status = redirect;
  }
  if (status >= 500) {
    return {
      id: 'reach',
      status: 'fail',
      code: 'server_unreachable',
      summary: `${host} answered HTTP ${status}.`,
      fix: 'The server is having trouble; retry in a few minutes.',
      details: { status },
    };
  }
  return { id: 'reach', status: 'pass', summary: `${host} answered HTTP ${status}.`, details: { status } };
}

type CredState = { ok: true; credPath: string; found: Inspection } | { ok: false; error: HgiError };

/** Reads the stored credentials once, before any request: this registers both tokens with `redact()`. */
export function prepareCredentials(base: string, env: NodeJS.ProcessEnv): CredState {
  try {
    const credPath = credentialsPath(base, env);
    return { ok: true, credPath, found: inspectCredentials(credPath) };
  } catch (err) {
    return { ok: false, error: toHgiError(err) };
  }
}

async function checkSignIn(input: DoctorInput, creds: CredState, meta: AsMetadata): Promise<CheckResult> {
  if (!creds.ok) return failFrom('sign_in', creds.error, SIGN_IN_FIX);
  const { credPath, found } = creds;
  const host = new URL(input.base).host;
  if (found.status === 'missing') {
    return { id: 'sign_in', status: 'fail', code: 'login_required', summary: `Not signed in to ${host}.`, fix: 'Run `hgi auth login` to sign in.' };
  }
  if (found.status !== 'ok') {
    try {
      readCredentials(credPath);
    } catch (err) {
      return failFrom('sign_in', err, SIGN_IN_FIX);
    }
  }
  try {
    const tokens = new TokenManager({ base: input.base, credPath });
    const before = tokens.loadCredentials().access_token;
    const authedFetch = createAuthedFetch(tokens, input.base);
    const info = await getUserinfo(meta, (url) => authedFetch(url, {}, { redirectKind: 'oauth', context: 'the userinfo endpoint' }), 'login');
    const after = inspectCredentials(credPath);
    const refreshed = after.status === 'ok' && after.creds.access_token !== before;
    return {
      id: 'sign_in',
      status: 'pass',
      summary: `Signed in as ${info.user.email} (${info.organization.name})${refreshed ? '; the access token was refreshed' : ''}.`,
      details: { email: info.user.email, organization: info.organization, refreshed },
    };
  } catch (err) {
    return failFrom('sign_in', err, SIGN_IN_FIX);
  }
}

function checkSkill(): CheckResult {
  const file = path.join(defaultSkillsDir(), 'hgi', 'SKILL.md');
  const refresh = 'Run `hgi skill install --force`.';
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return skip('skill', 'The agent skill is not installed; optional.', 'Run `hgi skill install` if you use Claude Code.');
    return { id: 'skill', status: 'warn', summary: `${file} cannot be read.`, fix: refresh, details: { path: file } };
  }
  if (!st.isFile()) return { id: 'skill', status: 'warn', summary: `${file} is not a regular file.`, fix: refresh, details: { path: file } };
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return { id: 'skill', status: 'warn', summary: `${file} cannot be read.`, fix: refresh, details: { path: file } };
  }
  if (text === SKILL_MD) return { id: 'skill', status: 'pass', summary: `${file} matches this version.`, details: { path: file } };
  return { id: 'skill', status: 'warn', summary: `${file} differs from this version's skill.`, fix: 'Run `hgi skill install --force` to refresh it.', details: { path: file } };
}

/** Runs every check in order. Nothing throws: each check reports its own failure, and dependants skip. */
export async function runChecks(input: DoctorInput): Promise<CheckResult[]> {
  const creds = prepareCredentials(input.base, input.env);
  const out: CheckResult[] = [];
  out.push(await guarded('version', () => checkVersion(input)));
  out.push(await guarded('node', () => checkNode(input)));
  out.push(await guarded('server_url', () => checkServerUrl(input)));
  out.push(await guarded('proxy', () => checkProxy(input)));
  out.push(await guarded('ca_certs', () => checkCaCerts(input)));
  const dnsResult = await guarded('dns', () => checkDns(input));
  out.push(dnsResult);

  const reach = dnsResult.status === 'fail'
    ? skip('reach', `Skipped: ${new URL(input.base).hostname} did not resolve.`, 'Fix the dns check first.')
    : await guarded('reach', () => checkReach(input));
  out.push(reach);

  let meta: AsMetadata | undefined;
  const oauth = reach.status !== 'pass'
    ? skip('oauth_metadata', 'Skipped: the server could not be reached.', 'Fix the reach check first.')
    : await guarded('oauth_metadata', async () => {
        try {
          meta = await discover(input.base);
          return { id: 'oauth_metadata', status: 'pass', summary: 'OAuth discovery succeeded.', details: { issuer: meta.issuer } };
        } catch (err) {
          return failFrom('oauth_metadata', err, OAUTH_FIX);
        }
      });
  out.push(oauth);

  const signedMeta = meta;
  out.push(
    signedMeta === undefined
      ? skip('sign_in', 'Skipped: OAuth discovery did not succeed.', 'Fix the oauth_metadata check first.')
      : await guarded('sign_in', () => checkSignIn(input, creds, signedMeta)),
  );
  out.push(await guarded('skill', () => checkSkill()));
  return out;
}
