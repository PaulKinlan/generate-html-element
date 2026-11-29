import test from 'node:test';
import assert from 'node:assert/strict';
import { Coordinator } from '../packages/generate-html/src/coordinator.js';

function withBrowserGlobals(options, fn) {
  const { supportsIframeCsp = false } = options || {};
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
  let blobSeq = 0;

  const createdIframes = [];
  const messageListeners = [];
  const parentMessages = [];
  const bodyChildren = [];

  class FakeIframe {
    constructor() {
      this.tagName = 'IFRAME';
      this.style = {};
      this.attributes = new Map();
      this.sandbox = '';
      this.src = '';
      this.onload = null;
      this.contentWindow = { postMessage() {} };
      this.removed = false;
      if (supportsIframeCsp) {
        this.csp = '';
      }
    }
    setAttribute(name, value) {
      this.attributes.set(name, String(value));
      if (name === 'csp' && supportsIframeCsp) {
        this.csp = String(value);
      }
    }
    getAttribute(name) {
      return this.attributes.has(name) ? this.attributes.get(name) : null;
    }
    removeAttribute(name) {
      this.attributes.delete(name);
    }
    remove() {
      this.removed = true;
      const idx = bodyChildren.indexOf(this);
      if (idx !== -1) bodyChildren.splice(idx, 1);
    }
  }

  const fakeDocument = {
    createElement(tag) {
      if (tag === 'iframe') {
        const iframe = new FakeIframe();
        createdIframes.push(iframe);
        return iframe;
      }
      return { tagName: tag.toUpperCase(), style: {} };
    },
    body: {
      appendChild(el) {
        bodyChildren.push(el);
        return el;
      },
      get children() {
        return bodyChildren;
      }
    }
  };

  const fakeWindow = {
    addEventListener(type, listener) {
      if (type === 'message') messageListeners.push(listener);
    },
    removeEventListener(type, listener) {
      if (type === 'message') {
        const idx = messageListeners.indexOf(listener);
        if (idx !== -1) messageListeners.splice(idx, 1);
      }
    },
    parent: {
      postMessage(data, origin) {
        parentMessages.push({ data, origin });
      }
    }
  };

  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;
  URL.createObjectURL = (blob) => {
    const id = `blob:test-${++blobSeq}`;
    blobContents.set(id, blob);
    return id;
  };
  URL.revokeObjectURL = (url) => {
    revokedUrls.push(url);
  };

  setGlobal('document', fakeDocument);
  setGlobal('window', fakeWindow);

  const restore = () => {
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
    for (const [key, desc] of originals.entries()) {
      if (desc === undefined) {
        delete globalThis[key];
      } else {
        Object.defineProperty(globalThis, key, desc);
      }
    }
  };

  return Promise.resolve()
    .then(() =>
      fn({
        blobContents,
        revokedUrls,
        createdIframes,
        messageListeners,
        parentMessages,
        setGlobal
      })
    )
    .finally(restore);
}

test('Coordinator Chrome AI flow passes template context, enforces strict sandbox, cleans up Blob URLs and listeners', async () => {
  await withBrowserGlobals({ supportsIframeCsp: false }, async (env) => {
    let capturedPrompt = '';
    let destroyed = false;

    env.setGlobal('LanguageModel', {
      async availability() {
        return 'available';
      },
      async create() {
        return {
          async promptStreaming(prompt) {
            capturedPrompt = prompt;
            return (async function* () {
              yield '```html\n';
              yield '<!DOCTYPE html><html><head></head><body><h1>Card</h1></body></html>\n';
              yield '```';
            })();
          },
          destroy() {
            destroyed = true;
          }
        };
      }
    });

    const coordinator = new Coordinator();
    await coordinator.generateContent({
      prompt: 'Build a profile card',
      provider: 'chrome-ai',
      type: 'html',
      contextContent: '<div class="card"><h2>Title</h2></div>',
      csp: "default-src 'none'; connect-src 'none';",
      debug: false
    });

    assert.equal(destroyed, true, 'Chrome AI session should be destroyed');
    assert.match(capturedPrompt, /Build a profile card/);
    assert.match(capturedPrompt, /<div class="card"><h2>Title<\/h2><\/div>/);
    assert.equal(env.createdIframes.length, 1);

    const iframe1 = env.createdIframes[0];
    assert.equal(iframe1.sandbox, 'allow-scripts allow-forms');
    assert.doesNotMatch(iframe1.sandbox, /allow-same-origin/);
    assert.equal(iframe1.getAttribute('csp'), null, 'fallback should inject meta CSP when iframe.csp IDL is absent');

    const html1 = await env.blobContents.get(iframe1.src).text();
    assert.match(html1, /<meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; connect-src &#39;none&#39;;">/);
    assert.match(html1, /<h1>Card<\/h1>/);
    assert.match(html1, /generated-content-resize/);

    // Verify resize forwarding
    assert.equal(env.messageListeners.length, 1);
    env.messageListeners[0]({ data: { type: 'generated-content-resize', height: 420 } });
    assert.deepEqual(env.parentMessages, [
      { data: { type: 'generated-content-resize', height: 420 }, origin: '*' }
    ]);

    // Second generation with an error should revoke previous Blob URL, remove old listener, and render escaped error HTML
    await coordinator.generateContent({
      prompt: 'Fail on missing key',
      provider: 'gemini',
      apiKey: '',
      type: 'html'
    });

    assert.equal(iframe1.removed, true);
    assert.deepEqual(env.revokedUrls, [iframe1.src]);
    assert.equal(env.messageListeners.length, 1);

    const iframe2 = env.createdIframes[1];
    const html2 = await env.blobContents.get(iframe2.src).text();
    assert.match(html2, /Generation Error/);
    assert.match(html2, /API Key is required for Gemini provider/);
  });
});

test('Coordinator uses native iframe csp attribute when supported', async () => {
  await withBrowserGlobals({ supportsIframeCsp: true }, async (env) => {
    const coordinator = new Coordinator();
    coordinator._render('<html><head></head><body><p>OK</p></body></html>', 'html', "default-src 'none';");

    const iframe = env.createdIframes[0];
    assert.equal(iframe.getAttribute('csp'), "default-src 'none';");
    const html = await env.blobContents.get(iframe.src).text();
    assert.doesNotMatch(html, /http-equiv="Content-Security-Policy"/);
  });
});
