import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'acorn';
import { describe, expect, it } from 'vitest';
import { BIN, HGI_BIN } from '../support/cli.js';

// The binary suite (scripts/test-binary-e2e.sh) deletes dist/, and the binary has no guard entry: it bundles a
// supported Node and builds from src/cli-main.ts.
describe.skipIf(HGI_BIN !== null)('startup guard entry (dist/bin.js)', () => {
  const source = (): string => fs.readFileSync(BIN, 'utf8');

  it('has no static import, so nothing else loads before the version check', () => {
    const ast = parse(source().replace(/^#!.*\n/, ''), { ecmaVersion: 2022, sourceType: 'module' });
    const statics = ast.body.filter((n) => n.type === 'ImportDeclaration' || n.type === 'ExportAllDeclaration' || n.type === 'ExportNamedDeclaration');
    expect(statics).toEqual([]);
    expect(source()).toContain("new URL(\"./cli-main.js\", import.meta.url)");
  });

  it('parses as ES2022, the newest syntax Node 18 understands', () => {
    expect(() => parse(source().replace(/^#!.*\n/, ''), { ecmaVersion: 2022, sourceType: 'module' })).not.toThrow();
  });

  it('exits 15 with the standard error body on an unsupported Node', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hgi-oldnode-'));
    try {
      const preload = path.join(dir, 'old-node.mjs');
      fs.writeFileSync(preload, "Object.defineProperty(process, 'versions', { value: { ...process.versions, node: '20.11.0' } });\n");
      for (const args of [['--help'], ['doctor', '--json'], ['--version']]) {
        const res = spawnSync(process.execPath, ['--import', preload, BIN, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: dir } });
        expect(res.status, res.stderr).toBe(15);
        expect(res.stdout).toBe('');
        const body = JSON.parse(res.stderr) as { error: Record<string, unknown> };
        expect(body.error).toMatchObject({ code: 'unsupported_runtime', exit_code: 15, details: { node_version: '20.11.0', required: '22.19.0' } });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
