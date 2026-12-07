import { describe, expect, it } from 'vitest';
import { baseUrlSource } from '../../src/doctor/checks.js';
import { detectInstallMethod, runningAsBinary } from '../../src/doctor/install-method.js';

const identity = (p: string) => p;

describe('install-method detection', () => {
  it('a single-executable binary outside Homebrew is `binary`', () => {
    expect(detectInstallMethod({ isSea: true, execPath: '/usr/local/bin/hgi', scriptPath: undefined, homebrewPrefix: undefined, realpath: identity })).toBe('binary');
  });
  it('a binary under a Cellar, or under HOMEBREW_PREFIX, is `homebrew`', () => {
    expect(
      detectInstallMethod({ isSea: true, execPath: '/opt/homebrew/bin/hgi', scriptPath: undefined, homebrewPrefix: undefined, realpath: () => '/opt/homebrew/Cellar/hgi/0.3.0/bin/hgi' }),
    ).toBe('homebrew');
    expect(detectInstallMethod({ isSea: true, execPath: '/home/linuxbrew/.linuxbrew/bin/hgi', scriptPath: undefined, homebrewPrefix: '/home/linuxbrew/.linuxbrew', realpath: identity })).toBe(
      'homebrew',
    );
    expect(detectInstallMethod({ isSea: true, execPath: '/home/linuxbrew/.linuxbrew-other/hgi', scriptPath: undefined, homebrewPrefix: '/home/linuxbrew/.linuxbrew', realpath: identity })).toBe(
      'binary',
    );
  });
  it('a script inside node_modules is `npm`, anything else `unknown`', () => {
    expect(
      detectInstallMethod({ isSea: false, execPath: '/usr/bin/node', scriptPath: '/usr/local/bin/hgi', homebrewPrefix: undefined, realpath: () => '/usr/local/lib/node_modules/@hginsights/hgi/dist/bin.js' }),
    ).toBe('npm');
    expect(detectInstallMethod({ isSea: false, execPath: '/usr/bin/node', scriptPath: '/src/hgi-cli/dist/bin.js', homebrewPrefix: undefined, realpath: identity })).toBe('unknown');
    expect(detectInstallMethod({ isSea: false, execPath: '/usr/bin/node', scriptPath: undefined, homebrewPrefix: undefined, realpath: identity })).toBe('unknown');
  });
  it('an unresolvable path falls back to the path as given', () => {
    const throws = () => {
      throw new Error('ENOENT');
    };
    expect(detectInstallMethod({ isSea: false, execPath: '/x', scriptPath: '/a/node_modules/hgi/dist/bin.js', homebrewPrefix: undefined, realpath: throws })).toBe('npm');
  });
  it('plain Node is not a binary', async () => {
    expect(await runningAsBinary()).toBe(false);
  });
});

describe('server URL source', () => {
  it('flag, then a non-blank HGI_BASE_URL, then the default', () => {
    expect(baseUrlSource('https://a.example', 'https://b.example')).toBe('flag');
    expect(baseUrlSource(undefined, 'https://b.example')).toBe('env');
    expect(baseUrlSource(undefined, '  ')).toBe('default');
    expect(baseUrlSource(undefined, undefined)).toBe('default');
  });
});
