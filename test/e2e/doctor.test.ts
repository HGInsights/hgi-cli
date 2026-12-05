import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { HGI_BIN, makeSandbox, readCreds, runCli, runCliInPty, type CliResult, type Sandbox } from '../support/cli.js';
import { errorBody, expireAccessToken, login, seedServer } from '../support/e2e.js';
import { FakeServer, closedPort } from '../support/fake-server.js';

const IDS = ['version', 'node', 'server_url', 'proxy', 'ca_certs', 'dns', 'reach', 'oauth_metadata', 'sign_in', 'skill'];

interface Check {
  id: string;
  status: 'pass' | 'warn' | 'fail' | 'skip';
  summary: string;
  fix?: string;
  code?: string;
  details?: Record<string, unknown>;
}
interface Report {
  schema: number;
  ok: boolean;
  hgi_version: string;
  checks: Check[];
}

const server = new FakeServer();
let sb: Sandbox;
let claudeDir: string;
/** Every token this test has seen (before and after refreshes); none may appear in any output. */
let secrets: string[];

beforeAll(() => server.start());
afterAll(() => server.stop());
beforeEach(() => {
  seedServer(server);
  claudeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hgi-claude-'));
  sb = makeSandbox(server.base, { CLAUDE_CONFIG_DIR: claudeDir });
  secrets = [];
});
afterEach(() => {
  sb.cleanup();
  fs.rmSync(claudeDir, { recursive: true, force: true });
});

function rememberTokens(): void {
  const c = readCreds(sb);
  secrets.push(c.access_token, c.refresh_token);
}

async function signIn(): Promise<void> {
  await login(sb);
  rememberTokens();
}

function assertNoSecrets(res: CliResult, extra: string[] = []): void {
  const out = res.stdout + res.stderr;
  for (const secret of [...secrets, ...extra]) {
    expect(out).not.toContain(secret);
    for (let i = 0; i + 8 <= secret.length; i += 1) {
      const piece = secret.slice(i, i + 8);
      if (out.includes(piece)) throw new Error(`output contains an 8-character piece of a secret: ${piece}`);
    }
  }
}

async function doctor(args: string[] = [], env: NodeJS.ProcessEnv = sb.env, cwd?: string): Promise<{ res: CliResult; report: Report }> {
  const res = await runCli(['doctor', '--json', ...args], env, { cwd });
  assertNoSecrets(res);
  const report = JSON.parse(res.stdout) as Report;
  return { res, report };
}

function check(report: Report, id: string): Check {
  const found = report.checks.find((c) => c.id === id);
  if (!found) throw new Error(`no ${id} check in ${JSON.stringify(report)}`);
  return found;
}

function expectWellFormed(report: Report): void {
  expect(report.schema).toBe(1);
  expect(report.checks.map((c) => c.id)).toEqual(IDS);
  for (const c of report.checks) {
    expect(['pass', 'warn', 'fail', 'skip']).toContain(c.status);
    if (c.status !== 'pass') expect(c.fix, c.id).toMatch(/\S/);
    if (c.status === 'fail') expect(c.code, c.id).toMatch(/^[a-z_]+$/);
  }
}

function expectExit14(res: CliResult, report: Report): void {
  expect(res.code, res.stderr).toBe(14);
  expect(report.ok).toBe(false);
  const { error } = errorBody(res);
  expect(error.code).toBe('doctor_check_failed');
  expect(error.exit_code).toBe(14);
  const failed = report.checks.filter((c) => c.status === 'fail').map((c) => ({ id: c.id, code: c.code }));
  expect(error.details?.failed_checks).toEqual(failed);
}

function mcpRequests() {
  return server.requests.filter((r) => r.path.startsWith('/api/ai/mcp') || r.rpcMethod !== undefined);
}

function ledgerFiles(dir: string): string[] {
  return (fs.readdirSync(dir, { recursive: true }) as string[]).filter((f) => path.basename(f).startsWith('ledger'));
}

/** A local HTTP server for timeout and body cases; `handler` decides per path. */
async function localServer(handler: http.RequestListener): Promise<{ base: string; close: () => Promise<void> }> {
  const srv = http.createServer(handler);
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as AddressInfo).port;
  return {
    base: `http://127.0.0.1:${port}`,
    close: async () => {
      srv.closeAllConnections();
      await new Promise<void>((r) => srv.close(() => r()));
    },
  };
}

describe('Story 1: every check, in order, free', () => {
  it('all passing: exit 0, ok, each id once in order, signed-in account, no MCP request, no ledger', async () => {
    await signIn();
    server.requests = [];
    const { res, report } = await doctor();
    expect(res.code, res.stderr).toBe(0);
    expect(res.stderr).toBe('');
    expectWellFormed(report);
    expect(report.ok).toBe(true);
    expect(report.hgi_version).toMatch(/^\d+\.\d+\.\d+/);
    expect(check(report, 'version').details).toMatchObject({ install_method: expect.stringMatching(/^(binary|homebrew|npm|unknown)$/) });
    expect(check(report, 'node').status).toBe(HGI_BIN ? 'skip' : 'pass');
    expect(check(report, 'server_url').details).toEqual({ url: server.base, source: 'env' });
    expect(check(report, 'sign_in')).toMatchObject({
      status: 'pass',
      details: { email: 'test@example.com', organization: { slug: 'example-org', name: 'Example Org' }, refreshed: false },
    });
    expect(check(report, 'skill').status).toBe('skip');
    expect(mcpRequests()).toEqual([]);
    expect(server.toolCalls()).toEqual([]);
    expect(ledgerFiles(sb.dir)).toEqual([]);
  });

  it('prints a table on a terminal, and -f table / --json / -f json agree', async () => {
    await signIn();
    const pty = await runCliInPty(['doctor'], sb.env);
    if (pty) {
      expect(pty.code).toBe(0);
      expect(pty.stdout).toMatch(/check\s+status\s+summary\s+fix/);
      expect(pty.stdout).not.toMatch(/"schema"/);
      assertNoSecrets(pty);
    }
    const table = await runCli(['doctor', '-f', 'table'], sb.env);
    expect(table.code, table.stderr).toBe(0);
    expect(table.stdout.split('\n')[0]).toMatch(/^check\s+status\s+summary\s+fix/);
    assertNoSecrets(table);
    const a = await runCli(['doctor', '--json'], sb.env);
    const b = await runCli(['doctor', '-f', 'json'], sb.env);
    expect(a.stdout).toBe(b.stdout);
  });

  it('an invalid -f, --timeout or base URL exits 2 before any check runs', async () => {
    server.requests = [];
    for (const args of [['-f', 'bogus'], ['--timeout', '0'], ['--timeout', 'abc'], ['--base-url', 'ftp://x']]) {
      const res = await runCli(['doctor', ...args], sb.env);
      expect(res.code, args.join(' ')).toBe(2);
      expect(res.stdout).toBe('');
      expect(errorBody(res).error.code).toBe('invalid_input');
    }
    expect(server.requests).toEqual([]);
  });
});

describe('Story 3: not signed in', () => {
  it('no credentials: exit 14, sign_in login_required, every other check still reported', async () => {
    const { res, report } = await doctor();
    expectWellFormed(report);
    expectExit14(res, report);
    expect(check(report, 'sign_in')).toMatchObject({ status: 'fail', code: 'login_required' });
    expect(check(report, 'sign_in').fix).toContain('hgi auth login');
    for (const id of ['version', 'node', 'server_url', 'proxy', 'dns', 'reach', 'oauth_metadata']) {
      expect(['pass', 'skip']).toContain(check(report, id).status);
    }
    expect(check(report, 'skill').status).toBe('skip');
  });

  it('a corrupt credentials file: sign_in local_state_error', async () => {
    await signIn();
    const file = path.join(sb.configDir, fs.readdirSync(sb.configDir).find((f) => f.startsWith('credentials-')) as string);
    fs.writeFileSync(file, '{not json', { mode: 0o600 });
    const { res, report } = await doctor();
    expectExit14(res, report);
    expect(check(report, 'sign_in')).toMatchObject({ status: 'fail', code: 'local_state_error' });
  });

  it('an expired access token is refreshed, and sign_in says so', async () => {
    await signIn();
    expireAccessToken(sb);
    const { res, report } = await doctor();
    expect(res.code, res.stderr).toBe(0);
    expect(check(report, 'sign_in')).toMatchObject({ status: 'pass', details: { refreshed: true } });
    expect(check(report, 'sign_in').summary).toMatch(/refreshed/);
    expect(server.refreshCalls).toBe(1);
    rememberTokens();
    assertNoSecrets(res);
  });

  it('a rejected refresh (invalid_grant) fails sign_in with `hgi auth login`', async () => {
    await signIn();
    expireAccessToken(sb);
    for (const row of server.rows) row.revoked = true;
    const { res, report } = await doctor();
    expectExit14(res, report);
    const signIn_ = check(report, 'sign_in');
    expect(signIn_).toMatchObject({ status: 'fail', code: 'login_expired' });
    expect(signIn_.fix).toContain('hgi auth login');
  });

  it('a config directory the workspace guard refuses is a sign_in failure, not a crash', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'hgi-repo-'));
    try {
      execFileSync('git', ['init', '-q', repo]);
      const env = { ...sb.env, HGI_CONFIG_DIR: path.join(repo, 'config') };
      const { res, report } = await doctor([], env, repo);
      expectWellFormed(report);
      expectExit14(res, report);
      expect(check(report, 'sign_in')).toMatchObject({ status: 'fail', code: 'invalid_input' });
      expect(check(report, 'sign_in').fix).toMatch(/\S/);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('hostile or malformed OAuth answers', () => {
  it('a server echoing the stored token as issuer never gets it printed', async () => {
    await signIn();
    server.issuerOverride = readCreds(sb).access_token;
    try {
      const { res, report } = await doctor();
      expectExit14(res, report);
      expect(check(report, 'oauth_metadata')).toMatchObject({ status: 'fail', code: 'oauth_error' });
    } finally {
      server.issuerOverride = null;
    }
  });

  it('metadata with no endpoints fails oauth_metadata with a fix', async () => {
    server.faults.push({ match: { path: '/.well-known/oauth-authorization-server' }, status: 200, body: {}, times: 5 });
    const { res, report } = await doctor();
    expectExit14(res, report);
    const oauth = check(report, 'oauth_metadata');
    expect(oauth).toMatchObject({ status: 'fail', code: 'oauth_error' });
    expect(oauth.summary).toMatch(/\S/);
    expect(oauth.fix).toContain('HGI_BASE_URL');
    expect(check(report, 'sign_in').status).toBe('skip');
  });
});

describe('Story 4: proxy and TLS', () => {
  it('a self-signed server: reach network_proxy_tls naming NODE_EXTRA_CA_CERTS; dependants skip; CA bundle states', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hgi-tls-'));
    const tls = await (async () => {
      execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem'), '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'ignore' });
      const srv = https.createServer({ key: fs.readFileSync(path.join(dir, 'k.pem')), cert: fs.readFileSync(path.join(dir, 'c.pem')) }, (_req, res) => res.end('{}'));
      await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
      return srv;
    })();
    const port = (tls.address() as AddressInfo).port;
    const secure = makeSandbox(`https://localhost:${port}`, { CLAUDE_CONFIG_DIR: claudeDir });
    try {
      const { res, report } = await doctor([], secure.env);
      expectWellFormed(report);
      expectExit14(res, report);
      const reach = check(report, 'reach');
      expect(reach).toMatchObject({ status: 'fail', code: 'network_proxy_tls' });
      expect(reach.summary).toMatch(/TLS verification failed/);
      expect(reach.fix).toContain('NODE_EXTRA_CA_CERTS');
      expect(check(report, 'oauth_metadata').status).toBe('skip');
      expect(check(report, 'sign_in').status).toBe('skip');
      expect(check(report, 'ca_certs').status).toBe('skip');

      const missing = path.join(dir, 'missing.pem');
      const caMissing = check((await doctor([], { ...secure.env, NODE_EXTRA_CA_CERTS: missing })).report, 'ca_certs');
      expect(caMissing.status).toBe('warn');
      expect(caMissing.summary).toContain(missing);

      const valid = check((await doctor([], { ...secure.env, NODE_EXTRA_CA_CERTS: path.join(dir, 'c.pem') })).report, 'ca_certs');
      expect(valid).toMatchObject({ status: 'pass', details: { certificates: 1, invalid: 0 } });

      const bad = path.join(dir, 'bad.pem');
      fs.writeFileSync(bad, '-----BEGIN CERTIFICATE-----\nbm90IGEgY2VydGlmaWNhdGU=\n-----END CERTIFICATE-----\n');
      expect(check((await doctor([], { ...secure.env, NODE_EXTRA_CA_CERTS: bad })).report, 'ca_certs')).toMatchObject({
        status: 'warn',
        details: { certificates: 0, invalid: 1 },
      });
    } finally {
      secure.cleanup();
      tls.closeAllConnections();
      await new Promise<void>((r) => tls.close(() => r()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a closed proxy with credentials: dns skipped, reach network_proxy_tls naming HTTPS_PROXY, credentials masked', async () => {
    const port = await closedPort();
    const proxied = makeSandbox('https://hgi.example.invalid', {
      HTTPS_PROXY: `http://alice:s3cret@127.0.0.1:${port}`,
      NO_PROXY: '',
      CLAUDE_CONFIG_DIR: claudeDir,
    });
    try {
      const { res, report } = await doctor([], proxied.env);
      expectExit14(res, report);
      expect(check(report, 'dns')).toMatchObject({ status: 'skip' });
      expect(check(report, 'dns').summary).toMatch(/resolved by the proxy/);
      const reach = check(report, 'reach');
      expect(reach).toMatchObject({ status: 'fail', code: 'network_proxy_tls' });
      expect(reach.fix).toContain('HTTPS_PROXY');
      const all = res.stdout + res.stderr;
      expect(all).toContain('[REDACTED]');
      expect(all).not.toContain('s3cret');
      expect(all).not.toContain('alice');
      expect(check(report, 'proxy').details).toMatchObject({ variables: { HTTPS_PROXY: `http://[REDACTED]@127.0.0.1:${port}` } });
    } finally {
      proxied.cleanup();
    }
  });
});

describe('Story 5: server unreachable', () => {
  it('a closed port from HGI_BASE_URL: exit 14, server_url env, reach server_unreachable, dependants skip', async () => {
    const base = `http://127.0.0.1:${await closedPort()}`;
    const env = { ...sb.env, HGI_BASE_URL: base };
    const { res, report } = await doctor([], env);
    expectWellFormed(report);
    expectExit14(res, report);
    expect(check(report, 'server_url').details).toEqual({ url: base, source: 'env' });
    expect(check(report, 'reach')).toMatchObject({ status: 'fail', code: 'server_unreachable' });
    expect(check(report, 'oauth_metadata').summary).toMatch(/Skipped/);
    expect(check(report, 'sign_in').summary).toMatch(/Skipped/);

    const flagged = await doctor(['--base-url', base], { ...sb.env, HGI_BASE_URL: server.base });
    expect(check(flagged.report, 'server_url').details).toEqual({ url: base, source: 'flag' });
  });

  it('an unresolvable host: dns server_unreachable, reach skipped', async () => {
    const env = { ...sb.env, HGI_BASE_URL: 'https://hgi.example.invalid', NO_PROXY: '' };
    const { res, report } = await doctor([], env);
    expectExit14(res, report);
    expect(check(report, 'dns')).toMatchObject({ status: 'fail', code: 'server_unreachable' });
    expect(check(report, 'reach').status).toBe('skip');
  });
});

describe('--timeout and response bodies', () => {
  it('bounds the reach GET and the OAuth requests', async () => {
    const hang = await localServer(() => undefined);
    const halfway = await localServer((req, res) => {
      if (req.url === '/') res.end('ok');
    });
    try {
      let started = Date.now();
      const reach = await doctor(['--timeout', '1'], { ...sb.env, HGI_BASE_URL: hang.base });
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(check(reach.report, 'reach')).toMatchObject({ status: 'fail', code: 'server_unreachable' });

      started = Date.now();
      const oauth = await doctor(['--timeout', '1'], { ...sb.env, HGI_BASE_URL: halfway.base });
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(check(oauth.report, 'reach').status).toBe('pass');
      expect(check(oauth.report, 'oauth_metadata')).toMatchObject({ status: 'fail', code: 'server_unreachable' });
    } finally {
      await hang.close();
      await halfway.close();
    }
  });

  it('never reads the reach body, so an endless one does not hold it up', async () => {
    const endless = await localServer((req, res) => {
      if (req.url !== '/') return void res.writeHead(404).end();
      res.writeHead(200, { 'content-type': 'text/plain' });
      const chunk = 'x'.repeat(64 * 1024);
      const pump = () => {
        while (res.write(chunk));
        res.once('drain', pump);
      };
      pump();
    });
    try {
      const started = Date.now();
      const { report } = await doctor(['--timeout', '30'], { ...sb.env, HGI_BASE_URL: endless.base });
      expect(Date.now() - started).toBeLessThan(15_000);
      expect(check(report, 'reach').status).toBe('pass');
    } finally {
      await endless.close();
    }
  });
});

describe('Story 7: the agent skill', () => {
  it('absent → skip, identical → pass, different → warn with `hgi skill install --force`; the exit stays 0', async () => {
    await signIn();
    let run = await doctor();
    expect(run.res.code).toBe(0);
    expect(check(run.report, 'skill').status).toBe('skip');

    expect((await runCli(['skill', 'install'], sb.env)).code).toBe(0);
    run = await doctor();
    expect(check(run.report, 'skill').status).toBe('pass');

    fs.appendFileSync(path.join(claudeDir, 'skills', 'hgi', 'SKILL.md'), '\nlocal edit\n');
    run = await doctor();
    expect(run.res.code, run.res.stderr).toBe(0);
    expect(check(run.report, 'skill')).toMatchObject({ status: 'warn' });
    expect(check(run.report, 'skill').fix).toContain('hgi skill install --force');
  });
});
