import { readFileSync } from 'node:fs';
import { defineConfig } from 'tsup';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as {
  version: string;
};

export default defineConfig({
  // `bin` is the Node-version guard and must not link the rest statically; `cli-main` is everything else.
  entry: { bin: 'src/bin.ts', 'cli-main': 'src/cli-main.ts' },
  format: ['esm'],
  target: 'node22',
  platform: 'node',
  clean: true,
  splitting: false,
  sourcemap: false,
  banner: { js: '#!/usr/bin/env node' },
  define: { __HGI_VERSION__: JSON.stringify(pkg.version) },
});
