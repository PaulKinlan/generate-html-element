import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CodeBlockParser,
  buildCSP,
  buildPromptWithContext,
  cleanMarkdown,
  escapeHtml,
  formatErrorHtml,
  injectCspMetaTag,
  prepareRenderedHtml
} from '../packages/generate-html/src/helpers.js';

test('escapeHtml escapes HTML tags and attribute quotes', () => {
  assert.equal(
    escapeHtml(`<div attr="a'b">&</div>`),
    '&lt;div attr=&quot;a&#39;b&quot;&gt;&amp;&lt;/div&gt;'
  );
  assert.equal(escapeHtml(null), '');
});

test('buildCSP isolates renderer from LLM API endpoints and honors custom CSP', () => {
  const geminiCoord = buildCSP({ provider: 'gemini', forRenderer: false });
  assert.match(geminiCoord, /default-src 'none'/);
  assert.match(geminiCoord, /connect-src https:\/\/generativelanguage\.googleapis\.com;/);

  const geminiRenderer = buildCSP({ provider: 'gemini', forRenderer: true });
  assert.match(geminiRenderer, /connect-src 'none';/);
  assert.doesNotMatch(geminiRenderer, /generativelanguage\.googleapis\.com/);

  const chromeCoord = buildCSP({ provider: 'chrome-ai', forRenderer: false });
  assert.match(chromeCoord, /connect-src 'none';/);

  const custom = "default-src 'self'; connect-src https://api.example.com";
  assert.equal(buildCSP({ provider: 'gemini', customCsp: custom, forRenderer: false }), custom);
  assert.equal(buildCSP({ provider: 'gemini', customCsp: custom, forRenderer: true }), custom);
});

test('injectCspMetaTag injects escaped CSP meta tag into head, html, or fragment', () => {
  const csp = `default-src 'none'; report-uri "https://x.test"`;
  const withHead = injectCspMetaTag('<!DOCTYPE html><html><HEAD lang="en"><title>T</title></HEAD><body></body></html>', csp);
  assert.match(
    withHead,
    /<HEAD lang="en">\n  <meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; report-uri &quot;https:\/\/x\.test&quot;">/
  );

  const withHtmlOnly = injectCspMetaTag('<html lang="en"><body>Hi</body></html>', "default-src 'none'");
  assert.match(
    withHtmlOnly,
    /<html lang="en">\n<meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;">\n<body>/
  );

  const fragment = injectCspMetaTag('<div>Hello</div>', "default-src 'none'");
  assert.ok(fragment.startsWith('<meta http-equiv="Content-Security-Policy"'));
});

test('buildPromptWithContext includes template context when present', () => {
  assert.equal(buildPromptWithContext('Make a clock', null, ' (HTML)'), 'Make a clock (HTML)');
  const withContext = buildPromptWithContext('Make a card', '<div class="card"></div>', ' (HTML)');
  assert.match(withContext, /Make a card/);
  assert.match(withContext, /<div class="card"><\/div>/);
  assert.match(withContext, /\(HTML\)$/);
});

test('formatErrorHtml escapes error messages to prevent XSS', () => {
  const html = formatErrorHtml(new Error('<img src=x onerror=alert(1)>'));
  assert.match(html, /Generation Error/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(html, /<img src=x/);
});

test('cleanMarkdown strips fenced wrappers with LF or CRLF', () => {
  assert.equal(cleanMarkdown('```html\n<p>Hi</p>\n```'), '<p>Hi</p>');
  assert.equal(cleanMarkdown('```svg\r\n<svg></svg>\r\n```'), '<svg></svg>');
  assert.equal(cleanMarkdown('```\n<div>ok</div>\n```'), '<div>ok</div>');
  assert.equal(cleanMarkdown(''), '');
});

test('prepareRenderedHtml injects default styles, resize script, and optional meta CSP safely', () => {
  const rendered = prepareRenderedHtml('<html><head></head><body><h1>Hi</h1></body></html>', 'html', {
    csp: "default-src 'none'",
    useMetaCsp: true
  });
  assert.match(rendered, /<meta http-equiv="Content-Security-Policy"/);
  assert.match(rendered, /<style>html, body \{ margin: 0; padding: 0; height: 100%; \}<\/style>/);
  assert.match(rendered, /generated-content-resize/);
  assert.ok(rendered.indexOf('generated-content-resize') < rendered.indexOf('</body>'));

  // Does not duplicate styles if a <style> tag with attributes already exists
  const styled = prepareRenderedHtml('<html><head><style type="text/css">body{}</style></head><body></body></html>', 'html');
  assert.equal((styled.match(/<style/gi) || []).length, 1);

  // Does not inject HTML styles or resize script for SVG images
  const svg = prepareRenderedHtml('<svg viewBox="0 0 10 10"></svg>', 'image');
  assert.equal(svg, '<svg viewBox="0 0 10 10"></svg>');
});

test('CodeBlockParser extracts fenced code across split chunks and stops at closing fence', () => {
  const parser = new CodeBlockParser();
  const chunks = [
    'Sure, here is the HTML:\n`',
    '``',
    'html\n',
    '<!DOCTYPE html>\n',
    '<html><body>Hello</body></html>\n`',
    '``\nHope this helps!'
  ];

  const results = [];
  for (const chunk of chunks) {
    const keepGoing = parser.feed(chunk);
    results.push(keepGoing);
    if (!keepGoing) break;
  }

  assert.equal(results.at(-1), false);
  assert.equal(parser.state, 'FINISHED');
  assert.equal(parser.getCode(), '<!DOCTYPE html>\n<html><body>Hello</body></html>\n');
});

test('CodeBlockParser supports bare fences and raw unfenced HTML fallback', () => {
  const bare = new CodeBlockParser();
  assert.equal(bare.feed('```\n<div>Bare</div>\n```'), false);
  assert.equal(bare.getCode(), '<div>Bare</div>\n');

  const unfenced = new CodeBlockParser();
  assert.equal(unfenced.feed('<!DOCTYPE html><html><body>Raw</body></html>'), true);
  assert.equal(unfenced.getCode(), '<!DOCTYPE html><html><body>Raw</body></html>');
});
