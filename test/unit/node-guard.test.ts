import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ERROR_EXIT } from '../../src/errors.js';
import { isSupportedNode, renderUnsupported, REQUIRED_NODE, UNSUPPORTED_EXIT, unsupportedRuntimeBody } from '../../src/node-guard.js';

describe('startup Node-version guard', () => {
  it('refuses Node older than 22.19 and accepts 22.19 and newer', () => {
    expect(isSupportedNode('v20.11.0')).toBe(false);
    expect(isSupportedNode('v22.18.0')).toBe(false);
    expect(isSupportedNode('v22.19.0')).toBe(true);
    expect(isSupportedNode('v24.0.0')).toBe(true);
    expect(isSupportedNode('22.19.1')).toBe(true);
    expect(isSupportedNode('v18.20.4')).toBe(false);
    expect(isSupportedNode('v23.0.0-nightly2026')).toBe(true);
  });

  it('matches engines.node in package.json', () => {
    const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8')) as { engines: { node: string } };
    expect(pkg.engines.node).toBe(`>=${REQUIRED_NODE}`);
  });

  it('uses the exit and error code registered in src/errors.ts', () => {
    expect(UNSUPPORTED_EXIT).toBe(15);
    expect(ERROR_EXIT.unsupported_runtime).toBe(UNSUPPORTED_EXIT);
  });

  it('builds the standard error body with the versions and an upgrade hint', () => {
    const body = unsupportedRuntimeBody('20.11.0');
    expect(body).toMatchObject({
      schema: 1,
      error: { code: 'unsupported_runtime', exit_code: 15, details: { node_version: '20.11.0', required: '22.19.0' } },
    });
    expect(body.error.message).toContain('20.11.0');
    expect(body.error.message).toContain('22.19.0');
    expect(body.error.hint).toMatch(/Upgrade Node to 22\.19 or newer/);
    expect(body.error.hint).toMatch(/Homebrew/);
    expect(body.error.hint).toMatch(/binary/);
  });

  it('renders JSON for machines and two lines for a terminal', () => {
    expect(JSON.parse(renderUnsupported('20.11.0', true))).toEqual(unsupportedRuntimeBody('20.11.0'));
    const human = renderUnsupported('20.11.0', false);
    expect(human).toMatch(/^hgi: hgi needs Node 22\.19\.0 or newer; this is Node 20\.11\.0\.\n {2}Upgrade Node/);
  });
});
