(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.WordExplainerBackgroundCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const CACHE_TTL_MS = 10 * 60 * 1000;
  const CACHE_MAX_ENTRIES = 50;

  const MAX_CONTEXT_CHARACTERS = 600;

  function getOutputTokenLimit(inputType, text, hasContext = false) {
    if (inputType === 'WORD') return hasContext ? 800 : 700;
    if (inputType === 'PHRASE') return hasContext ? 1_000 : 900;
    const length = typeof text === 'string' ? text.length : 0;
    return Math.min(8_000, Math.max(1_200, 800 + Math.ceil(length * 0.9)));
  }

  function extractSseEvents(buffer) {
    const parts = String(buffer || '').split(/\r?\n\r?\n/);
    return { events: parts.slice(0, -1), remainder: parts.at(-1) || '' };
  }

  function normalizeSourceKind(sourceKind) {
    return String(sourceKind || '').toUpperCase() === 'OCR' ? 'OCR' : 'SELECTION';
  }

  // 单词和短语附带所在句子，模型才能判断“本句中的意思”。原文本身、过短或无关的上下文不发送。
  function normalizeContext(context, text, inputType) {
    if (inputType !== 'WORD' && inputType !== 'PHRASE') return '';
    const clean = String(context || '').replace(/\s+/g, ' ').trim();
    const source = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean || !source) return '';
    if (clean.toLocaleLowerCase('en-US') === source.toLocaleLowerCase('en-US')) return '';
    if (!clean.toLocaleLowerCase('en-US').includes(source.toLocaleLowerCase('en-US'))) return '';
    if (clean.length <= MAX_CONTEXT_CHARACTERS) return clean;
    const index = clean.toLocaleLowerCase('en-US').indexOf(source.toLocaleLowerCase('en-US'));
    const start = Math.max(0, Math.min(index - Math.floor((MAX_CONTEXT_CHARACTERS - source.length) / 2), clean.length - MAX_CONTEXT_CHARACTERS));
    return clean.slice(start, start + MAX_CONTEXT_CHARACTERS).trim();
  }

  function buildExplanationUserPayload(inputType, text, sourceKind, context = '') {
    const normalizedInputType = ['WORD', 'PHRASE', 'PASSAGE'].includes(inputType) ? inputType : 'PASSAGE';
    const payload = {
      input_type: normalizedInputType,
      output_scope: normalizedInputType === 'PASSAGE' && String(text || '').length > 4000
        ? 'TRANSLATION_ONLY'
        : 'STANDARD',
      source_kind: normalizeSourceKind(sourceKind),
      source_text: String(text || ''),
    };
    const cleanContext = normalizeContext(context, text, normalizedInputType);
    if (cleanContext) payload.context = cleanContext;
    return payload;
  }

  function buildCacheKey(model, mode, inputType, text, sourceKind, context = '') {
    return JSON.stringify([model, mode, inputType, normalizeSourceKind(sourceKind), text, context || '']);
  }

  function isRetryableStatus(status) {
    return [408, 429, 500, 502, 503, 504].includes(Number(status));
  }

  class ExpiringLruCache {
    constructor(maxEntries = CACHE_MAX_ENTRIES, ttlMs = CACHE_TTL_MS) {
      this.maxEntries = maxEntries;
      this.ttlMs = ttlMs;
      this.entries = new Map();
    }

    get(key, now = Date.now()) {
      const entry = this.entries.get(key);
      if (!entry) return null;
      if (now - entry.savedAt > this.ttlMs) {
        this.entries.delete(key);
        return null;
      }
      this.entries.delete(key);
      this.entries.set(key, entry);
      return entry.value;
    }

    set(key, value, now = Date.now()) {
      this.entries.delete(key);
      this.entries.set(key, { value, savedAt: now });
      while (this.entries.size > this.maxEntries) {
        this.entries.delete(this.entries.keys().next().value);
      }
    }

    // Service Worker 空闲约 30 秒就会被回收；导出后存进 storage.session，重启后再恢复。
    serialize(now = Date.now()) {
      return [...this.entries.entries()].filter(([, entry]) => now - entry.savedAt <= this.ttlMs);
    }

    restore(serialized, now = Date.now()) {
      if (!Array.isArray(serialized)) return;
      for (const item of serialized) {
        if (!Array.isArray(item) || typeof item[0] !== 'string') continue;
        const entry = item[1];
        if (!entry || typeof entry.value !== 'string' || !Number.isFinite(entry.savedAt)) continue;
        if (now - entry.savedAt > this.ttlMs || this.entries.has(item[0])) continue;
        this.entries.set(item[0], { value: entry.value, savedAt: entry.savedAt });
      }
      while (this.entries.size > this.maxEntries) {
        this.entries.delete(this.entries.keys().next().value);
      }
    }
  }

  return {
    CACHE_MAX_ENTRIES,
    CACHE_TTL_MS,
    MAX_CONTEXT_CHARACTERS,
    ExpiringLruCache,
    buildCacheKey,
    buildExplanationUserPayload,
    extractSseEvents,
    getOutputTokenLimit,
    isRetryableStatus,
    normalizeContext,
    normalizeSourceKind,
  };
});
