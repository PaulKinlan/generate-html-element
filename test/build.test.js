import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('clean monorepo build builds @paulkinlan/generate-html before demo and inlines coordinator', async (t) => {
  const libDist = resolve(repoRoot, 'packages/generate-html/dist');
  const demoDist = resolve(repoRoot, 'packages/demo/dist');

  rmSync(libDist, { recursive: true, force: true });
  rmSync(demoDist, { recursive: true, force: true });

  execFileSync('npm', ['run', 'build'], {
    cwd: repoRoot,
    stdio: 'pipe'
  });

  const libBundlePath = resolve(libDist, 'generate-html.js');
  const demoIndexPath = resolve(demoDist, 'index.html');

  assert.equal(existsSync(libBundlePath), true, 'generate-html.js should be built');
  assert.equal(existsSync(demoIndexPath), true, 'demo index.html should be built');

  const libCode = readFileSync(libBundlePath, 'utf8');
  assert.match(libCode, /<!DOCTYPE html>/, 'coordinator HTML should be inlined in generate-html.js');
  assert.match(libCode, /customElements\.define\(["']generate-html["']/, 'custom element should be defined');
  assert.match(libCode, /allow-scripts/, 'coordinator sandbox should be configured');

  const demoHtml = readFileSync(demoIndexPath, 'utf8');
  assert.match(demoHtml, /<script type="module"[^>]+src="\/assets\/index-[^"]+\.js"/);
  assert.doesNotMatch(demoHtml, /<script type="module" src="\/src\/generate-html\.js">/);

  const demoAssets = readdirSync(resolve(demoDist, 'assets'));
  assert.ok(
    demoAssets.some((f) => /^index-.*\.js$/.test(f)),
    'demo build should emit bundled index-*.js'
  );

  await t.test('built GenerateHtml custom element invalidates CSP cache on provider change, isolates resize events, and cleans up on disconnect', async () => {
    const originals = new Map();
    const setGlobal = (key, value) => {
      if (!originals.has(key)) {
        originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
      }
      Object.defineProperty(globalThis, key, {
        value,
        configurable: true,
        writable: true
      });
    };

    const blobContents = new Map();
    const revokedUrls = [];
    const messageListeners = [];
    const definedElements = new Map();
    let blobSeq = 0;
    let observerDisconnected = false;

    class FakeIframe {
      constructor() {
        this.style = {};
        this.attributes = new Map();
        this.src = '';
        this.onload = null;
        this.contentWindow = { postMessage() {} };
      }
      setAttribute(name, value) {
        this.attributes.set(name, String(value));
      }
      getAttribute(name) {
        return this.attributes.has(name) ? this.attributes.get(name) : null;
      }
      removeAttribute(name) {
        this.attributes.delete(name);
      }
    }

    class FakeHTMLElement {
      constructor() {
        this._attrs = new Map();
        this.style = {};
        this.shadowRoot = null;
        this._templateHtml = null;
      }
      attachShadow() {
        const iframe = new FakeIframe();
        this.shadowRoot = {
          _innerHTML: '',
          set innerHTML(v) {
            this._innerHTML = v;
          },
          get innerHTML() {
            return this._innerHTML;
          },
          getElementById(id) {
            return id === 'coordinator-frame' ? iframe : null;
          }
        };
        return this.shadowRoot;
      }
      setAttribute(name, value) {
        const oldVal = this._attrs.has(name) ? this._attrs.get(name) : null;
        this._attrs.set(name, String(value));
        if (typeof this.attributeChangedCallback === 'function') {
          this.attributeChangedCallback(name, oldVal, String(value));
        }
      }
      getAttribute(name) {
        return this._attrs.has(name) ? this._attrs.get(name) : null;
      }
      hasAttribute(name) {
        return this._attrs.has(name);
      }
      querySelector(selector) {
        if (selector === 'template' && this._templateHtml !== null) {
          return { innerHTML: this._templateHtml };
        }
        return null;
      }
    }

    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = (blob) => {
      const id = `blob:elem-${++blobSeq}`;
      blobContents.set(id, blob);
      return id;
    };
    URL.revokeObjectURL = (url) => {
      revokedUrls.push(url);
    };

    setGlobal('window', {
      addEventListener(type, listener) {
        if (type === 'message') messageListeners.push(listener);
      },
      removeEventListener(type, listener) {
        if (type === 'message') {
          const idx = messageListeners.indexOf(listener);
          if (idx !== -1) messageListeners.splice(idx, 1);
        }
      }
    });
    setGlobal('HTMLElement', FakeHTMLElement);
    setGlobal('customElements', {
      define(name, ctor) {
        definedElements.set(name, ctor);
      },
      get(name) {
        return definedElements.get(name);
      }
    });
    setGlobal('MutationObserver', class {
      observe() {}
      disconnect() {
        observerDisconnected = true;
      }
    });

    try {
      const bundleUrl = pathToFileURL(libBundlePath).href + `?t=${Date.now()}`;
      const mod = await import(bundleUrl);
      const GenerateHtml = mod.GenerateHtml || definedElements.get('generate-html');
      assert.ok(GenerateHtml, 'GenerateHtml custom element class should be registered and exported');

      const el = new GenerateHtml();
      el._templateHtml = '  <article>Template</article>  ';
      el.connectedCallback();

      assert.equal(messageListeners.length, 1);
      const initialBlobUrl = el._iframe.src;
      const initialHtml = await blobContents.get(initialBlobUrl).text();
      const initialCspMatch = initialHtml.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/);
      assert.ok(initialCspMatch, 'initial coordinator HTML should include CSP meta tag fallback');
      assert.match(initialCspMatch[1], /generativelanguage\.googleapis\.com/);
      assert.equal(el._extractContextContent(), '<article>Template</article>');

      // Switching provider to chrome-ai MUST invalidate cached CSP and revoke old Blob URL
      el.setAttribute('provider', 'chrome-ai');
      assert.equal(revokedUrls.includes(initialBlobUrl), true, 'previous coordinator Blob URL should be revoked');
      const updatedHtml = await blobContents.get(el._iframe.src).text();
      const updatedCspMatch = updatedHtml.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/);
      assert.ok(updatedCspMatch, 'updated coordinator HTML should include CSP meta tag fallback');
      assert.doesNotMatch(updatedCspMatch[1], /generativelanguage\.googleapis\.com/);
      assert.match(updatedCspMatch[1], /connect-src &#39;none&#39;;/);

      // Resize messages from another window must be ignored; matching source updates height in content mode
      el.setAttribute('sizing', 'content');
      messageListeners[0]({
        source: { other: true },
        data: { type: 'generated-content-resize', height: 999 }
      });
      assert.equal(el.style.height, '');

      messageListeners[0]({
        source: el._iframe.contentWindow,
        data: { type: 'generated-content-resize', height: 350 }
      });
      assert.equal(el.style.height, '350px');

      // Disconnecting MUST remove the exact bound resize listener, disconnect observer, and revoke Blob URL
      const secondBlobUrl = el._iframe.src;
      el.disconnectedCallback();
      assert.equal(messageListeners.length, 0, 'message listener must be cleanly removed on disconnect');
      assert.equal(observerDisconnected, true, 'MutationObserver must be disconnected');
      assert.equal(revokedUrls.includes(secondBlobUrl), true, 'active coordinator Blob URL must be revoked');
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
      for (const [key, desc] of originals.entries()) {
        if (desc === undefined) {
          delete globalThis[key];
        } else {
          Object.defineProperty(globalThis, key, desc);
        }
      }
    }
  });
});
