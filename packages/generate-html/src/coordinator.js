import * as Comlink from 'comlink';
import { GoogleGenAI } from '@google/genai';
import {
  CodeBlockParser,
  buildPromptWithContext,
  cleanMarkdown,
  formatErrorHtml,
  prepareRenderedHtml
} from './helpers.js';

export { CodeBlockParser };

export class Coordinator {
  constructor() {
    this.renderContainer = null;
    this._renderBlobUrl = null;
    this._resizeHandler = null;
    this.debug = false;
  }

  log(...args) {
    if (this.debug) {
      console.log(...args);
    }
  }

  _cleanupRender() {
    if (this.renderContainer) {
      this.renderContainer.remove();
      this.renderContainer = null;
    }

    if (this._renderBlobUrl) {
      URL.revokeObjectURL(this._renderBlobUrl);
      this._renderBlobUrl = null;
    }

    if (this._resizeHandler) {
      window.removeEventListener('message', this._resizeHandler);
      this._resizeHandler = null;
    }
  }

  async generateContent(config) {
    this.debug = !!config.debug;
    this.log('[Coordinator] generateContent called with config:', {
      ...config,
      apiKey: config.apiKey ? '***' : undefined,
      csp: config.csp ? '***' : undefined
    });
    const { prompt, apiKey, model, provider, type, csp, contextContent } = config;

    if (!prompt) return;

    this._cleanupRender();

    let content = '';

    try {
      if (provider === 'chrome-ai') {
        this.log('[Coordinator] Using Chrome AI provider');
        content = await this._generateChromeAI(prompt, model, type, contextContent);
      } else {
        this.log('[Coordinator] Using Gemini provider');
        content = await this._generateGemini(prompt, apiKey, model, type, contextContent);
      }
    } catch (error) {
      console.error('[Coordinator] Generation failed:', error);
      content = formatErrorHtml(error);
    }

    this.log('[Coordinator] Rendering content (length: ' + content.length + ')');
    this._render(content, type, csp);
  }

  async _generateGemini(prompt, apiKey, model, type, contextContent) {
    this.log('[Coordinator] _generateGemini start');
    if (!apiKey) throw new Error('API Key is required for Gemini provider');

    const client = new GoogleGenAI({ apiKey });

    let systemInstruction = 'You are a helpful assistant.';
    let promptSuffix = '';

    if (type === 'image') {
      systemInstruction =
        'You are an image generator. Generate an SVG image. Return the raw SVG code wrapped in a markdown code block (```svg ... ```). Do not explain the output.';
      promptSuffix = ' (Return SVG in markdown code block)';
    } else {
      systemInstruction =
        'You are a web developer. Generate a self-contained HTML page with CSS/JS. Return the raw HTML code wrapped in a markdown code block (```html ... ```). Do not explain the output. Start with <!DOCTYPE html>. Do not link to external CSS or JS files. All styling and scripts must be embedded inline.';
      promptSuffix = ' (Return HTML in markdown code block)';
    }

    const userPrompt = buildPromptWithContext(prompt, contextContent, promptSuffix);

    this.log('[Coordinator] Gemini System Instruction:', systemInstruction);
    this.log('[Coordinator] Gemini User Prompt:', userPrompt);

    const responseStream = await client.models.generateContentStream({
      model: model || 'gemini-2.5-flash-latest',
      contents: [
        {
          role: 'user',
          parts: [
            { text: systemInstruction },
            { text: userPrompt }
          ]
        }
      ]
    });

    const parser = new CodeBlockParser();
    for await (const chunk of responseStream) {
      const chunkText = chunk.text;
      if (chunkText) {
        if (!parser.feed(chunkText)) {
          this.log('[Coordinator] Gemini: Code block closed, stopping stream.');
          break;
        }
      }
    }

    const finalCode = parser.getCode();
    this.log('[Coordinator] Gemini Final Code Length:', finalCode.length);
    this.log('[Coordinator] _generateGemini complete');
    return finalCode;
  }

  async _generateChromeAI(prompt, model, type, contextContent) {
    this.log('[Coordinator] _generateChromeAI start');
    const languageModelApi = globalThis.LanguageModel || globalThis.window?.LanguageModel;
    if (!languageModelApi) {
      throw new Error('Chrome AI (window.LanguageModel) is not supported or enabled in this browser.');
    }

    const availability = await languageModelApi.availability();

    if (availability === 'unavailable' || availability === 'no') {
      throw new Error('Chrome AI (window.LanguageModel) is not supported or enabled in this browser.');
    }

    const systemPrompt =
      type === 'image'
        ? 'Generate an SVG image. Return the raw SVG code wrapped in a markdown code block (```svg ... ```). Do not explain the output.'
        : 'Generate a self-contained HTML page with CSS/JS. Return the raw HTML code wrapped in a markdown code block (```html ... ```). Do not explain the output. Do not link to external CSS or JS files. All styling and scripts must be embedded inline.';

    const userPrompt = buildPromptWithContext(prompt, contextContent);

    this.log('[Coordinator] Chrome AI System Prompt:', systemPrompt);
    this.log('[Coordinator] Chrome AI User Prompt:', userPrompt);

    const session = await languageModelApi.create({
      initialPrompts: [
        {
          role: 'system',
          content: systemPrompt
        }
      ],
      expectedInputs: [{ type: 'text' }]
    });

    try {
      const stream = await session.promptStreaming(userPrompt);
      const parser = new CodeBlockParser();

      for await (const chunk of stream) {
        this.log('[Coordinator] Chrome AI Chunk:', chunk);
        if (!parser.feed(chunk)) {
          this.log('[Coordinator] Chrome AI: Code block closed, stopping stream.');
          break;
        }
      }

      const finalCode = parser.getCode();
      this.log('[Coordinator] Chrome AI Final Code Length:', finalCode.length);
      this.log('[Coordinator] _generateChromeAI complete');
      return finalCode;
    } finally {
      if (typeof session?.destroy === 'function') {
        session.destroy();
      }
    }
  }

  _cleanMarkdown(text) {
    return cleanMarkdown(text);
  }

  _render(content, type, csp) {
    const iframe = document.createElement('iframe');
    iframe.style.width = '100%';
    iframe.style.height = '100%';
    iframe.style.border = 'none';
    iframe.style.display = 'block';
    iframe.sandbox = 'allow-scripts allow-forms';

    let useMetaCsp = false;
    if (csp) {
      const supportsCspAttribute = 'csp' in iframe;
      if (supportsCspAttribute) {
        this.log('[Coordinator] Using iframe csp attribute for renderer');
        iframe.setAttribute('csp', csp);
      } else {
        this.log('[Coordinator] Falling back to CSP meta tag injection for renderer');
        useMetaCsp = true;
      }
    }

    this.log('[Coordinator] _render content:', content);
    const finalContent = prepareRenderedHtml(content, type, { csp, useMetaCsp });
    this.log('[Coordinator] _render finalContent:', finalContent);

    const blob = new Blob([finalContent], { type: 'text/html' });
    this._renderBlobUrl = URL.createObjectURL(blob);
    iframe.src = this._renderBlobUrl;

    document.body.appendChild(iframe);
    this.renderContainer = iframe;

    // Listen for messages from the nested iframe and forward them up
    this._resizeHandler = (event) => {
      if (event.data && event.data.type === 'generated-content-resize') {
        this.log('[Coordinator] Forwarding resize:', event.data.height);
        window.parent.postMessage(event.data, '*');
      }
    };
    window.addEventListener('message', this._resizeHandler);
  }
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  Comlink.expose(new Coordinator());
}
