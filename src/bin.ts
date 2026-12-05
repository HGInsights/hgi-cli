// The npm entry. It checks the Node version before anything else is loaded: the rest of hgi is a separate
// file (`cli-main.js`) reached through a computed import(), so an unsupported Node gets a clear exit 15
// instead of whatever the full bundle would crash on. It imports nothing but the guard, which is bundled in.
import { isSupportedNode, renderUnsupported, UNSUPPORTED_EXIT } from './node-guard.js';

const running = process.versions.node;
if (isSupportedNode(running)) {
  await import(new URL('./cli-main.js', import.meta.url).href);
} else {
  const asJson = process.argv.includes('--json-errors') || !process.stderr.isTTY;
  process.stderr.write(renderUnsupported(running, asJson));
  process.exitCode = UNSUPPORTED_EXIT;
}
