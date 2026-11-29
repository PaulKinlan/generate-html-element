import * as Comlink from 'comlink';
// Import coordinator HTML as bundled string from virtual module (build-time embedding)
import coordinatorHtml from 'virtual:coordinator-html';
import { buildCSP, injectCspMetaTag } from './helpers.js';

export class GenerateHtml extends HTMLElement {
  static get observedAttributes() {
    return ['prompt', 'api-key', 'model', 'provider', 'type', 'sizing', 'csp', 'debug'];
  }

  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this._coordinator = null;
    this._iframe = null;
    this._coordinatorBlobUrl = null;
    this._mutationObserver = null;
    this._currentCsp = null;
    this._currentRendererCsp = null;
    this._currentContentHeight = null;
    this._boundHandleResize = this._handleResize.bind(this);
  }

  connectedCallback() {
    this.render();
    this._initCoordinator();
    window.addEventListener('message', this._boundHandleResize);
    this._observeContentChanges();
  }

  disconnectedCallback() {
    window.removeEventListener('message', this._boundHandleResize);
    if (this._mutationObserver) {
      this._mutationObserver.disconnect();
      this._mutationObserver = null;
    }
    if (this._coordinatorBlobUrl) {
      URL.revokeObjectURL(this._coordinatorBlobUrl);
      this._coordinatorBlobUrl = null;
    }
  }

  attributeChangedCallback(name, oldValue, newValue) {
    if (oldValue !== newValue) {
      if (this.hasAttribute('debug')) {
        console.log(`[GenerateHtml] Attribute changed: ${name} from '${oldValue}' to '${newValue}'`);
      }
      if (name === 'prompt' && newValue) {
        this.triggerGeneration();
      }
      if (name === 'sizing') {
        this._updateSizing();
      }
      if (name === 'csp' || name === 'provider') {
        // Invalidate cached CSP and re-initialize coordinator with the updated policy
        this._currentCsp = null;
        this._currentRendererCsp = null;
        this._initCoordinator();
      }
    }
  }

  render() {
    this.shadowRoot.innerHTML = `
      <style>
        :host {
          display: block;
          width: 100%;
          height: 100%;
          border: 1px solid #ccc;
          position: relative;
        }
        iframe {
          width: 100%;
          height: 100%;
          border: none;
          display: block;
        }
      </style>
      <iframe
        id="coordinator-frame"
        sandbox="allow-scripts"
        allow="language-model">
      </iframe>
    `;
    this._iframe = this.shadowRoot.getElementById('coordinator-frame');
  }

  async _initCoordinator() {
    if (!this._iframe) return;

    if (this._coordinatorBlobUrl) {
      URL.revokeObjectURL(this._coordinatorBlobUrl);
      this._coordinatorBlobUrl = null;
    }

    const csp = this._buildCSP(false);
    const supportsCspAttribute = 'csp' in this._iframe;

    let htmlForIframe = coordinatorHtml;
    if (supportsCspAttribute) {
      if (this.hasAttribute('debug')) {
        console.log('[GenerateHtml] Using iframe csp attribute');
      }
      this._iframe.setAttribute('csp', csp);
    } else {
      if (this.hasAttribute('debug')) {
        console.log('[GenerateHtml] Falling back to CSP meta tag injection');
      }
      this._iframe.removeAttribute('csp');
      htmlForIframe = injectCspMetaTag(coordinatorHtml, csp);
    }

    const blob = new Blob([htmlForIframe], { type: 'text/html' });
    this._coordinatorBlobUrl = URL.createObjectURL(blob);
    this._iframe.src = this._coordinatorBlobUrl;

    this._iframe.onload = () => {
      if (this.hasAttribute('debug')) {
        console.log('[GenerateHtml] Coordinator iframe loaded from embedded blob URL with CSP');
      }
      this._coordinator = Comlink.wrap(Comlink.windowEndpoint(this._iframe.contentWindow));

      if (this.getAttribute('prompt')) {
        this.triggerGeneration();
      }
    };
  }

  _buildCSP(forRenderer = false) {
    const provider = this.getAttribute('provider') || 'gemini';
    const customCsp = this.getAttribute('csp');

    if (customCsp) {
      if (this.hasAttribute('debug')) {
        console.log(`[GenerateHtml] Using custom CSP${forRenderer ? ' for renderer' : ''}:`, customCsp);
      }
      return customCsp;
    }

    if (forRenderer && this._currentRendererCsp) {
      return this._currentRendererCsp;
    }
    if (!forRenderer && this._currentCsp) {
      return this._currentCsp;
    }

    const csp = buildCSP({ provider, customCsp, forRenderer });

    if (this.hasAttribute('debug')) {
      console.log(`[GenerateHtml] Built CSP${forRenderer ? ' for renderer' : ' for coordinator'}:`, csp);
    }

    if (forRenderer) {
      this._currentRendererCsp = csp;
    } else {
      this._currentCsp = csp;
    }

    return csp;
  }

  async triggerGeneration() {
    if (!this._coordinator) return;

    if (this.hasAttribute('debug')) {
      console.log('[GenerateHtml] Triggering generation...');
    }
    const config = {
      prompt: this.getAttribute('prompt'),
      apiKey: this.getAttribute('api-key'),
      model: this.getAttribute('model'),
      provider: this.getAttribute('provider') || 'gemini',
      type: this.getAttribute('type') || 'html',
      contextContent: this._extractContextContent(),
      csp: this._buildCSP(true),
      debug: this.hasAttribute('debug')
    };

    try {
      await this._coordinator.generateContent(config);
    } catch (e) {
      console.error('Error communicating with coordinator:', e);
    }
  }

  // Public API to force regeneration
  generate() {
    this.triggerGeneration();
  }

  _handleResize(event) {
    if (this._iframe?.contentWindow && event.source && event.source !== this._iframe.contentWindow) {
      return;
    }

    if (event.data && event.data.type === 'generated-content-resize') {
      if (this.hasAttribute('debug')) {
        console.log('[GenerateHtml] Received resize:', event.data.height);
      }
      this._currentContentHeight = event.data.height;
      this._updateSizing();
    }
  }

  _updateSizing() {
    const sizing = this.getAttribute('sizing');
    if (this.hasAttribute('debug')) {
      console.log(`[GenerateHtml] Updating sizing. Mode: ${sizing}, Height: ${this._currentContentHeight}`);
    }
    if (sizing === 'content' && this._currentContentHeight) {
      this.style.height = `${this._currentContentHeight}px`;
    } else {
      this.style.height = '';
    }
  }

  _extractContextContent() {
    const template = this.querySelector('template');
    if (template) {
      return template.innerHTML.trim();
    }
    return null;
  }

  _observeContentChanges() {
    if (typeof MutationObserver === 'undefined') return;
    this._mutationObserver = new MutationObserver(() => {
      if (this.getAttribute('prompt')) {
        this.triggerGeneration();
      }
    });

    this._mutationObserver.observe(this, {
      childList: true,
      subtree: false
    });
  }
}

if (typeof customElements !== 'undefined' && !customElements.get('generate-html')) {
  customElements.define('generate-html', GenerateHtml);
}
