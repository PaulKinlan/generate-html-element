import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pkgPlugin, {
  buildCoordinatorHtml,
  escapeInlineScript
} from '../packages/generate-html/plugin.js';
import rootPlugin from '../vite-plugin-coordinator-inline.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkgRoot = resolve(repoRoot, 'packages/generate-html');

test('escapeInlineScript prevents premature </script> breakout', () => {
  const escaped = escapeInlineScript('const s = "</script><SCRIPT></SCRIPT>";');
  assert.doesNotMatch(escaped, /<\/script/i);
  assert.match(escaped, /<\\\/script/i);
});

test('buildCoordinatorHtml wraps escaped code in a valid HTML document', () => {
  const html = buildCoordinatorHtml('console.log("</script>");');
  assert.match(html, /^<!DOCTYPE html>/);
  assert.match(html, /<script type="module">/);
  // Only the real closing </script> tag should appear
  assert.equal((html.match(/<\/script>/gi) || []).length, 1);
  assert.match(html, /<\\\/script>/);
});

test('package coordinator-inline plugin resolves virtual id and loads dev html', () => {
  const plugin = pkgPlugin();
  plugin.configResolved({ command: 'serve', root: pkgRoot });

  const resolved = plugin.resolveId('virtual:coordinator-html');
  assert.equal(resolved, '\0virtual:coordinator-html');
  assert.equal(plugin.resolveId('other-module'), undefined);

  const loaded = plugin.load(resolved);
  assert.match(loaded, /^export default "/);
  assert.match(loaded, /src\/coordinator\.js/);
});

test('root coordinator-inline plugin preserves $$ and $& sequences and escapes </script>', () => {
  const plugin = rootPlugin();
  plugin.configResolved({ command: 'build', root: repoRoot });

  const resolved = plugin.resolveId('virtual:coordinator-html');
  const placeholderModule = plugin.load(resolved);
  assert.equal(placeholderModule, 'export default "__COORDINATOR_HTML_PLACEHOLDER__";');

  const coordCode = 'const pattern = "$$ $& </script>";';
  const bundle = {
    'assets/coordinator-abc.js': { type: 'chunk', code: coordCode },
    'assets/main-xyz.js': { type: 'chunk', code: 'const html = "__COORDINATOR_HTML_PLACEHOLDER__";' }
  };

  plugin.generateBundle({}, bundle);

  const mainCode = bundle['assets/main-xyz.js'].code;
  assert.doesNotMatch(mainCode, /__COORDINATOR_HTML_PLACEHOLDER__/);
  // Evaluate the resulting JS expression to verify exact uncorrupted string
  const extractedHtml = new Function(`${mainCode}; return html;`)();
  assert.match(extractedHtml, /\$\$ \$&/);
  assert.equal((extractedHtml.match(/<\/script>/gi) || []).length, 1);
});
