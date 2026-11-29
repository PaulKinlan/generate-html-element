/**
 * Escape HTML special characters including quotes so text is safe in both
 * HTML element bodies and double/single-quoted attribute values.
 * @param {string} text
 * @returns {string}
 */
export function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Build a Content Security Policy string for either the coordinator or renderer iframe.
 * @param {{ provider?: string, customCsp?: string | null, forRenderer?: boolean }} [options]
 * @returns {string}
 */
export function buildCSP({ provider = 'gemini', customCsp = null, forRenderer = false } = {}) {
  if (customCsp) {
    return customCsp;
  }

  let csp =
    "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob:; style-src 'unsafe-inline'; img-src data: blob:; font-src data: blob:; frame-src blob:;";

  if (!forRenderer) {
    if (provider === 'gemini') {
      csp += ' connect-src https://generativelanguage.googleapis.com;';
    } else if (provider === 'chrome-ai') {
      csp += " connect-src 'none';";
    } else {
      csp += " connect-src 'none';";
    }
  } else {
    csp += " connect-src 'none';";
  }

  return csp;
}

/**
 * Inject a CSP <meta> tag into an HTML string (used when iframe `csp` IDL attribute is unsupported).
 * @param {string} html
 * @param {string} csp
 * @returns {string}
 */
export function injectCspMetaTag(html, csp) {
  if (!csp) return html;
  const escapedCsp = escapeHtml(csp);
  const cspMetaTag = `<meta http-equiv="Content-Security-Policy" content="${escapedCsp}">`;

  const headMatch = html.match(/<head[^>]*>/i);
  if (headMatch) {
    const headTagEnd = headMatch.index + headMatch[0].length;
    return html.slice(0, headTagEnd) + '\n  ' + cspMetaTag + html.slice(headTagEnd);
  }

  const htmlMatch = html.match(/<html[^>]*>/i);
  if (htmlMatch) {
    const htmlTagEnd = htmlMatch.index + htmlMatch[0].length;
    return html.slice(0, htmlTagEnd) + '\n' + cspMetaTag + '\n' + html.slice(htmlTagEnd);
  }

  return cspMetaTag + '\n' + html;
}

/**
 * Build a prompt string that optionally incorporates <template> context.
 * @param {string} prompt
 * @param {string | null | undefined} contextContent
 * @param {string} [promptSuffix]
 * @returns {string}
 */
export function buildPromptWithContext(prompt, contextContent, promptSuffix = '') {
  if (contextContent) {
    return `${prompt}\n\nPlease use the following structure/template as a reference or starting point:\n\n${contextContent}\n${promptSuffix}`;
  }
  return prompt + promptSuffix;
}

/**
 * Format an error into a safely escaped HTML fragment for rendering in the sandboxed iframe.
 * @param {unknown} error
 * @returns {string}
 */
export function formatErrorHtml(error) {
  const message =
    error && typeof error === 'object' && 'message' in error
      ? String(error.message)
      : String(error);

  return `
        <style>
          html, body { margin: 0; padding: 0; height: 100%; }
          body { font-family: system-ui; padding: 20px; color: #d32f2f; background: #ffebee; box-sizing: border-box; }
        </style>
        <h3>Generation Error</h3>
        <p>${escapeHtml(message)}</p>
        <p>Check console for details.</p>
      `;
}

/**
 * Strip surrounding markdown code fences if present.
 * @param {string} text
 * @returns {string}
 */
export function cleanMarkdown(text) {
  if (!text) return '';
  return text
    .trim()
    .replace(/^```(?:html|svg|xml)?\r?\n/i, '')
    .replace(/\r?\n```$/, '');
}

const RESIZE_SCRIPT = `
        <script>
          (function() {
            const sendResize = () => {
              const height = document.documentElement.scrollHeight;
              window.parent.postMessage({ type: 'generated-content-resize', height }, '*');
            };

            window.addEventListener('load', () => {
              sendResize();
            });

            if (typeof ResizeObserver !== 'undefined' && document.body) {
              const observer = new ResizeObserver(() => {
                sendResize();
              });
              observer.observe(document.body);
            }

            if (document.readyState === 'complete' || document.readyState === 'interactive') {
              sendResize();
            }
          })();
        </script>
      `;

/**
 * Prepare HTML or SVG content for rendering in the sandboxed renderer iframe.
 * @param {string} content
 * @param {string} type
 * @param {{ csp?: string | null, useMetaCsp?: boolean }} [options]
 * @returns {string}
 */
export function prepareRenderedHtml(content, type, { csp = null, useMetaCsp = false } = {}) {
  let finalContent = content || '';

  if (csp && useMetaCsp) {
    finalContent = injectCspMetaTag(finalContent, csp);
  }

  if (type !== 'image') {
    const defaultStyles = `<style>html, body { margin: 0; padding: 0; height: 100%; }</style>`;
    if (!/<style[\s>]/i.test(finalContent)) {
      if (/<head[^>]*>/i.test(finalContent)) {
        finalContent = finalContent.replace(/<head[^>]*>/i, (match) => match + defaultStyles);
      } else {
        finalContent = defaultStyles + finalContent;
      }
    }

    if (/<\/body>/i.test(finalContent)) {
      finalContent = finalContent.replace(/<\/body>/i, (match) => RESIZE_SCRIPT + match);
    } else {
      finalContent += RESIZE_SCRIPT;
    }
  }

  return finalContent;
}

/**
 * Streaming parser that extracts the first fenced HTML/SVG/XML code block from LLM output,
 * with a fallback to raw content when the model omits markdown fences.
 */
export class CodeBlockParser {
  constructor() {
    this.buffer = '';
    this.state = 'WAITING'; // WAITING, IN_BLOCK, FINISHED
    this.capturedCode = '';
  }

  /**
   * Processes a chunk of text.
   * @param {string} chunk - The new text chunk.
   * @returns {boolean} - True if processing should continue, False if block is finished.
   */
  feed(chunk) {
    if (this.state === 'FINISHED') return false;
    if (!chunk) return true;

    this.buffer += chunk;

    if (this.state === 'WAITING') {
      // Match opening fence followed by a newline, or language tag immediately before '<'
      const startMatch = this.buffer.match(/```(?:html|svg|xml)?\r?\n|```(?:html|svg|xml)(?=\s*<)/i);
      if (startMatch) {
        this.state = 'IN_BLOCK';
        const skipLength = startMatch[0].length;
        this.capturedCode = this.buffer.slice(startMatch.index + skipLength);
        this.buffer = '';
      }
    } else if (this.state === 'IN_BLOCK') {
      this.capturedCode += chunk;
    }

    if (this.state === 'IN_BLOCK') {
      const endMatch = this.capturedCode.indexOf('```');
      if (endMatch !== -1) {
        this.capturedCode = this.capturedCode.slice(0, endMatch);
        this.state = 'FINISHED';
        return false;
      }
    }

    return true;
  }

  /**
   * Returns extracted code, falling back to raw buffered output if no fence appeared.
   * @returns {string}
   */
  getCode() {
    if (this.state === 'WAITING') {
      return cleanMarkdown(this.buffer);
    }
    return this.capturedCode;
  }
}
