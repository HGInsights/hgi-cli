import fs from 'node:fs';
import path from 'node:path';

export type InstallMethod = 'binary' | 'homebrew' | 'npm' | 'unknown';

export interface InstallProbe {
  isSea: boolean;
  execPath: string;
  scriptPath: string | undefined;
  homebrewPrefix: string | undefined;
  realpath?: (p: string) => string;
}

function safeRealpath(realpath: (p: string) => string, p: string): string {
  try {
    return realpath(p);
  } catch {
    return path.resolve(p);
  }
}

/** How this `hgi` was installed: the Homebrew formula and the release tarballs both ship the single-executable binary. */
export function detectInstallMethod(probe: InstallProbe): InstallMethod {
  const realpath = probe.realpath ?? fs.realpathSync;
  if (probe.isSea) {
    const exec = safeRealpath(realpath, probe.execPath);
    const prefix = probe.homebrewPrefix ? safeRealpath(realpath, probe.homebrewPrefix) : undefined;
    if (exec.includes('/Cellar/hgi/')) return 'homebrew';
    if (prefix && (exec === prefix || exec.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`))) return 'homebrew';
    return 'binary';
  }
  if (probe.scriptPath) {
    const script = safeRealpath(realpath, probe.scriptPath);
    if (script.split(path.sep).includes('node_modules')) return 'npm';
  }
  return 'unknown';
}

/** True inside a Node single-executable application. Any failure to ask (an older Node, no `node:sea`) means no. */
export async function runningAsBinary(): Promise<boolean> {
  try {
    const sea = (await import('node:sea')) as { isSea?: () => boolean };
    return typeof sea.isSea === 'function' && sea.isSea();
  } catch {
    return false;
  }
}
