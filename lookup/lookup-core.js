// 外部程序查词窗口的纯计算逻辑：参数解析、文字整理、窗口定位。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.WordExplainerLookupCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const MAX_INPUT_CHARACTERS = 20_000;
  const DEFAULT_WINDOW_SIZE = Object.freeze({ width: 460, height: 520 });
  const MIN_WINDOW_SIZE = Object.freeze({ width: 320, height: 240 });

  function clamp(value, min, max) {
    const safeMax = Math.max(min, max);
    return Math.min(safeMax, Math.max(min, value));
  }

  // PDF 阅读器复制出的文字按行断开；行尾连字符后接小写字母时视为断词。
  function normalizeSelectionText(raw) {
    return String(raw ?? '')
      .replace(/\r\n?/g, '\n')
      .replace(/([A-Za-z])-\n(?=[a-z])/g, '$1')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // "x,y,dx,dy"，单位为屏幕物理像素。旧版 SumatraPDF 不替换占位符时返回 null。
  function parseScreenRect(raw) {
    const parts = String(raw ?? '').split(',').map((part) => part.trim());
    if (parts.length !== 4 || parts.some((part) => !/^-?\d+(?:\.\d+)?$/.test(part))) return null;
    const [x, y, dx, dy] = parts.map(Number);
    return {
      left: Math.min(x, x + dx),
      top: Math.min(y, y + dy),
      right: Math.max(x, x + dx),
      bottom: Math.max(y, y + dy),
    };
  }

  function parseLookupParams(search) {
    const params = new URLSearchParams(search);
    const text = normalizeSelectionText(params.get('text'));
    const page = Number.parseInt(params.get('page') || '', 10);
    const title = String(params.get('title') || '').trim().slice(0, 200);
    return {
      text,
      tooLong: text.length > MAX_INPUT_CHARACTERS,
      mode: String(params.get('mode') || '').toUpperCase() === 'EN' ? 'EN' : 'ZH',
      anchor: parseScreenRect(params.get('rect')),
      title: title || 'SumatraPDF',
      page: Number.isFinite(page) && page > 0 ? page : null,
    };
  }

  function normalizeWindowSize(stored, screen) {
    const maxWidth = Math.max(MIN_WINDOW_SIZE.width, screen.width);
    const maxHeight = Math.max(MIN_WINDOW_SIZE.height, screen.height);
    const width = Number(stored?.width);
    const height = Number(stored?.height);
    return {
      width: Math.round(clamp(Number.isFinite(width) ? width : DEFAULT_WINDOW_SIZE.width, MIN_WINDOW_SIZE.width, maxWidth)),
      height: Math.round(clamp(Number.isFinite(height) ? height : DEFAULT_WINDOW_SIZE.height, MIN_WINDOW_SIZE.height, maxHeight)),
    };
  }

  // anchor 为物理像素，scale 为屏幕缩放比例；返回 chrome.windows 使用的 DIP 坐标。
  // 优先放在选区下方，空间不足时放到上方，都不够时放在空间较大的一侧并压到屏幕内。
  function computeLookupWindowBounds({ anchor, scale = 1, size, screen, gap = 12 }) {
    const ratio = Number(scale) > 0 ? Number(scale) : 1;
    const { width, height } = normalizeWindowSize(size, screen);
    const screenRight = screen.left + screen.width;
    const screenBottom = screen.top + screen.height;

    if (!anchor) {
      return {
        left: Math.round(screen.left + (screen.width - width) / 2),
        top: Math.round(screen.top + (screen.height - height) / 2),
        width,
        height,
      };
    }

    const box = {
      left: anchor.left / ratio,
      top: anchor.top / ratio,
      right: anchor.right / ratio,
      bottom: anchor.bottom / ratio,
    };
    const spaceBelow = screenBottom - box.bottom - gap;
    const spaceAbove = box.top - gap - screen.top;
    let top;
    if (spaceBelow >= height) top = box.bottom + gap;
    else if (spaceAbove >= height) top = box.top - gap - height;
    else top = spaceBelow >= spaceAbove ? box.bottom + gap : box.top - gap - height;

    return {
      left: Math.round(clamp(box.left, screen.left, screenRight - width)),
      top: Math.round(clamp(top, screen.top, screenBottom - height)),
      width,
      height,
    };
  }

  return {
    MAX_INPUT_CHARACTERS,
    DEFAULT_WINDOW_SIZE,
    computeLookupWindowBounds,
    normalizeSelectionText,
    normalizeWindowSize,
    parseLookupParams,
    parseScreenRect,
  };
});
