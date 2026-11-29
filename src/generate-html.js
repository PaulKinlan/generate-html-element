import * as Comlink from 'comlink';
// Side-effect import to ensure coordinator.js gets bundled
import './coordinator.js';
// Import coordinator HTML as bundled string from virtual module (build-time embedding)
import coordinatorHtml from 'virtual:coordinator-html';

class GenerateHtml extends HTMLElement {
  static get observedAttributes() {
    return ['prompt', 'api-key', 'model', 'provider', 'type', 'sizing', 'csp'];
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
      console.log(`[GenerateHtml] Attribute changed: ${name} from '${oldValue}' to '${newValue}'`);
      // If prompt changes, trigger generation
      if (name === 'prompt' && newValue) {
        this.triggerGeneration();
      }
      if (name === 'sizing') {
        this._updateSizing();
      }
      if (name === 'csp' || name === 'provider') {
        // Invalidate cached CSP before re-initializing coordinator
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

  _escapeHtml(text) {
    return String(text ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  async _initCoordinator() {
    if (!this._iframe) return;

    if (this._coordinatorBlobUrl) {
      URL.revokeObjectURL(this._coordinatorBlobUrl);
      this._coordinatorBlobUrl = null;
    }

    // Build CSP based on provider and custom attribute
    const csp = this._buildCSP();

    // Detect native iframe `csp` IDL support (setAttribute/getAttribute always echoes arbitrary attributes)
    const supportsCspAttribute = 'csp' in this._iframe;

    if (supportsCspAttribute) {
      console.log('[GenerateHtml] Using iframe csp attribute');
      this._iframe.setAttribute('csp', csp);
      const blob = new Blob([coordinatorHtml], { type: 'text/html' });
      this._coordinatorBlobUrl = URL.createObjectURL(blob);
      this._iframe.src = this._coordinatorBlobUrl;
    } else {
      console.log('[GenerateHtml] Falling back to CSP meta tag injection');
      this._iframe.removeAttribute('csp');

      let modifiedHtml = coordinatorHtml;
      const escapedCsp = this._escapeHtml(csp);
      const cspMetaTag = `<meta http-equiv="Content-Security-Policy" content="${escapedCsp}">`;

      const headMatch = modifiedHtml.match(/<head[^>]*>/i);
      if (headMatch) {
        const headTagEnd = headMatch.index + headMatch[0].length;
        modifiedHtml = modifiedHtml.substring(0, headTagEnd) + '\n  ' + cspMetaTag + modifiedHtml.substring(headTagEnd);
      } else {
        const htmlMatch = modifiedHtml.match(/<html[^>]*>/i);
        if (htmlMatch) {
          const htmlTagEnd = htmlMatch.index + htmlMatch[0].length;
          modifiedHtml = modifiedHtml.substring(0, htmlTagEnd) + '\n' + cspMetaTag + '\n' + modifiedHtml.substring(htmlTagEnd);
        } else {
          modifiedHtml = cspMetaTag + '\n' + modifiedHtml;
        }
      }

      const blob = new Blob([modifiedHtml], { type: 'text/html' });
      this._coordinatorBlobUrl = URL.createObjectURL(blob);
      this._iframe.src = this._coordinatorBlobUrl;
    }
    
    // Wait for iframe load
    this._iframe.onload = () => {
      console.log('[GenerateHtml] Coordinator iframe loaded from embedded blob URL with CSP');
      // Initialize Comlink
      this._coordinator = Comlink.wrap(Comlink.windowEndpoint(this._iframe.contentWindow));
      
      // If we already have a prompt, generate immediately
      if (this.getAttribute('prompt')) {
        this.triggerGeneration();
      }
    };
  }

  _buildCSP(forRenderer = false) {
    const provider = this.getAttribute('provider') || 'gemini';
    const customCsp = this.getAttribute('csp');
    
    // If custom CSP is provided, use it for both coordinator and renderer
    // This gives users full control over permissions in both layers
    if (customCsp) {
      console.log(`[GenerateHtml] Using custom CSP${forRenderer ? ' for renderer' : ''}:`, customCsp);
      return customCsp;
    }
    
    // Return cached CSP if available
    if (forRenderer && this._currentRendererCsp) {
      return this._currentRendererCsp;
    }
    if (!forRenderer && this._currentCsp) {
      return this._currentCsp;
    }
    
    // Default CSP: Lock down everything by default
    // Note: 'unsafe-inline' and 'unsafe-eval' are necessary here because:
    // 1. The AI generates inline scripts/styles which cannot be predicted for nonce/hash
    // 2. The content runs in a sandboxed iframe without 'allow-same-origin', 
    //    preventing access to parent context, localStorage, or cookies
    // 3. This is the security tradeoff for allowing dynamic AI-generated interactive content
    let csp = "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob:; style-src 'unsafe-inline'; img-src data: blob:; font-src data: blob:; frame-src blob:;";
    
    // Add provider-specific origins ONLY for coordinator, not for renderer
    // Security: Renderer should not be able to connect to LLM APIs
    if (!forRenderer) {
      if (provider === 'gemini') {
        csp += " connect-src https://generativelanguage.googleapis.com;";
      } else if (provider === 'chrome-ai') {
        // Chrome AI is local, no external connections needed
        csp += " connect-src 'none';";
      }
    } else {
      // Renderer should not be able to connect to external APIs
      csp += " connect-src 'none';";
    }
    
    console.log(`[GenerateHtml] Built CSP${forRenderer ? ' for renderer' : ' for coordinator'}:`, csp);
    
    // Cache the built CSP
    if (forRenderer) {
      this._currentRendererCsp = csp;
    } else {
      this._currentCsp = csp;
    }
    
    return csp;
  }

  async triggerGeneration() {
    if (!this._coordinator) return;

    console.log('[GenerateHtml] Triggering generation...');
    const config = {
      prompt: this.getAttribute('prompt'),
      apiKey: this.getAttribute('api-key'),
      model: this.getAttribute('model'),
      provider: this.getAttribute('provider') || 'gemini',
      type: this.getAttribute('type') || 'html',
      contextContent: this._extractContextContent(),
      csp: this._buildCSP(true) // Build CSP for renderer (without LLM API access)
    };

    // Call the coordinator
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
      console.log('[GenerateHtml] Received resize:', event.data.height);
      this._currentContentHeight = event.data.height;
      this._updateSizing();
    }
  }

  _updateSizing() {
    const sizing = this.getAttribute('sizing');
    console.log(`[GenerateHtml] Updating sizing. Mode: ${sizing}, Height: ${this._currentContentHeight}`);
    if (sizing === 'content' && this._currentContentHeight) {
      this.style.height = `${this._currentContentHeight}px`;
      // Also update the internal iframe container if needed, but :host style should suffice
    } else {
      // Reset to default or CSS defined
      this.style.height = ''; 
    }
  }

  _extractContextContent() {
    // Look for a <template> element inside this custom element
    const template = this.querySelector('template');
    if (template) {
      return template.innerHTML.trim();
    }
    return null;
  }

  _observeContentChanges() {
    // Watch for changes to direct child nodes (e.g., template being added/removed)
    // Only observe childList to avoid excessive triggers from nested content changes
    this._mutationObserver = new MutationObserver(() => {
      // If there's already a prompt, regenerate when content changes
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

customElements.define('generate-html', GenerateHtml);
