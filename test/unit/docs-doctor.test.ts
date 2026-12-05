import fs from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (file: string) => fs.readFileSync(file, 'utf8');

function section(text: string, heading: string): string {
  const start = text.indexOf(`${heading}\n`);
  if (start < 0) throw new Error(`missing ${heading}`);
  const level = heading.split(' ')[0] as string;
  const rest = text.slice(start + heading.length + 1);
  const next = rest.search(new RegExp(`^#{1,${level.length}} `, 'm'));
  return next < 0 ? rest : rest.slice(0, next);
}

describe('hgi doctor docs', () => {
  it('README troubleshooting opens with hgi doctor: free, local, and `hgi doctor --json` for support', () => {
    const bullets = section(read('README.md'), '### Troubleshooting').trim().split('\n- ');
    const first = bullets[0] as string;
    expect(first).toContain('hgi doctor');
    expect(first).toMatch(/free/);
    expect(first).toMatch(/locally/);
    expect(first).toContain('hgi doctor --json');
    expect(first).toMatch(/support/);
  });

  it('output-formats documents the report shape, ids in order, statuses and table columns', () => {
    const doc = section(read('docs/output-formats.md'), '## `hgi doctor`');
    expect(doc).toContain('"schema": 1');
    expect(doc).toContain('`version`, `node`, `server_url`, `proxy`, `ca_certs`, `dns`, `reach`, `oauth_metadata`, `sign_in`, `skill`');
    for (const word of ['`pass`', '`warn`', '`fail`', '`skip`', '`fix`', '`code`', '`install_method`', '`source`']) expect(doc).toContain(word);
    expect(doc).toContain('`check`, `status`, `summary`, `fix`');
  });

  it('exit-codes has rows 14 and 15, the doctor stdout exception, and the new details', () => {
    const doc = read('docs/exit-codes.md');
    expect(doc).toMatch(/^\| 14 \| `doctor_check_failed` \|/m);
    expect(doc).toMatch(/^\| 15 \| `unsupported_runtime` \|/m);
    expect(section(doc, '## The error body')).toMatch(/exit 14 from `hgi doctor`, where the full report is printed on stdout/);
    expect(doc).toContain('`failed_checks` on `doctor_check_failed`');
    expect(doc).toContain('`node_version` and `required` on `unsupported_runtime`');
  });
});
