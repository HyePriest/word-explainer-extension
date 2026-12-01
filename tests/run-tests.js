'use strict';

const assert = require('node:assert/strict');
const manifest = require('../manifest.json');
const { isPageOcrShortcut } = require('../shortcuts.js');
const {
  calculatePopoverPlacement,
  calculateTriggerOrigin,
  rectanglesOverlap,
} = require('../positioning.js');
const {
  ExpiringLruCache,
  buildCacheKey,
  buildExplanationUserPayload,
  extractSseEvents,
  getOutputTokenLimit,
  isRetryableStatus,
  normalizeContext,
} = require('../background-core.js');
const {
  analyzeTextLines,
  chooseOcrPageSegmentation,
  getTextLineRegions,
} = require('../ocr-layout.js');
const {
  normalizeExplanationMarkdown,
  parseMarkdown,
} = require('../output-formatting.js');
const {
  computeLookupWindowBounds,
  normalizeSelectionText,
  parseLookupParams,
  parseScreenRect,
} = require('../lookup/lookup-core.js');

let passed = 0;
function test(name, run) {
  run();
  passed += 1;
  process.stdout.write(`✓ ${name}\n`);
}

function placementRect(placement) {
  return {
    left: placement.left,
    top: placement.top,
    right: placement.left + placement.width,
    bottom: placement.top + placement.height,
  };
}

test('三行选区与大翻译框保持分离', () => {
  const anchor = { left: 372, right: 1580, top: 133, bottom: 232 };
  const placement = calculatePopoverPlacement({
    anchor,
    width: 616,
    height: 702,
    viewportWidth: 1630,
    viewportHeight: 950,
    gap: 10,
    edgePadding: 8,
  });
  assert.equal(placement.side, 'below');
  assert.equal(placement.top, 242);
  assert.equal(placement.autoFitHeight, true);
  assert.equal(rectanglesOverlap(placementRect(placement), anchor), false);
});

test('只有鼠标落点时优先上下避让', () => {
  const anchor = { left: 865, right: 865, top: 98, bottom: 138, preferVertical: true };
  const placement = calculatePopoverPlacement({
    anchor,
    width: 616,
    height: 702,
    viewportWidth: 1280,
    viewportHeight: 854,
    gap: 10,
    edgePadding: 8,
  });
  assert.equal(placement.side, 'below');
  assert.equal(placement.top, 148);
  assert.equal(rectanglesOverlap(placementRect(placement), anchor), false);
});

test('选区靠近底部时放到上方', () => {
  const anchor = { left: 180, right: 720, top: 700, bottom: 730 };
  const placement = calculatePopoverPlacement({
    anchor,
    width: 380,
    height: 322,
    viewportWidth: 1280,
    viewportHeight: 854,
    gap: 10,
    edgePadding: 8,
  });
  assert.equal(placement.side, 'above');
  assert.equal(rectanglesOverlap(placementRect(placement), anchor), false);
});

test('SSE 在任意字节位置拆分后仍能还原事件', () => {
  const source = [
    'data: {"choices":[{"delta":{"content":"声乐"}}]}',
    'data: {"choices":[{"delta":{"content":"老师"}}]}',
    'data: [DONE]',
  ].join('\n\n') + '\n\n';
  for (let split = 1; split < source.length; split += 1) {
    let buffer = '';
    const events = [];
    for (const chunk of [source.slice(0, split), source.slice(split)]) {
      buffer += chunk;
      const extracted = extractSseEvents(buffer);
      buffer = extracted.remainder;
      events.push(...extracted.events);
    }
    assert.equal(buffer, '');
    assert.deepEqual(events, source.trim().split(/\n\n/));
  }
});

test('输出上限随长文长度增长且不超过 8000', () => {
  assert.equal(getOutputTokenLimit('WORD', 'word'), 700);
  assert.equal(getOutputTokenLimit('PHRASE', 'in context'), 900);
  assert.equal(getOutputTokenLimit('PASSAGE', 'short sentence'), 1200);
  assert.equal(getOutputTokenLimit('PASSAGE', 'x'.repeat(20_000)), 8000);
});

test('短时缓存支持过期与 LRU 淘汰', () => {
  const cache = new ExpiringLruCache(2, 100);
  cache.set('a', 'A', 0);
  cache.set('b', 'B', 1);
  assert.equal(cache.get('a', 2), 'A');
  cache.set('c', 'C', 3);
  assert.equal(cache.get('b', 4), null);
  assert.equal(cache.get('a', 101), null);
});

test('只重试临时 HTTP 状态', () => {
  for (const status of [408, 429, 500, 502, 503, 504]) assert.equal(isRetryableStatus(status), true);
  for (const status of [400, 401, 403, 404]) assert.equal(isRetryableStatus(status), false);
});

test('OCR 请求带有独立来源标记且不会复用普通划词缓存', () => {
  const ocrPayload = buildExplanationUserPayload('PASSAGE', 'Recognized text', 'OCR');
  assert.deepEqual(ocrPayload, {
    input_type: 'PASSAGE',
    output_scope: 'STANDARD',
    source_kind: 'OCR',
    source_text: 'Recognized text',
  });
  assert.notEqual(
    buildCacheKey('model', 'ZH', 'PASSAGE', 'Recognized text', 'OCR'),
    buildCacheKey('model', 'ZH', 'PASSAGE', 'Recognized text', 'SELECTION')
  );
});

test('普通英文的冗余语言状态会从最终显示中移除', () => {
  const output = normalizeExplanationMarkdown(
    '**语言：英文（无明显拼写错误）**\n\n**译文：**\n这是译文。',
    'PASSAGE'
  );
  assert.equal(output, '**译文：**\n这是译文。');
});

test('多段译文只保留标签加粗并统一正文格式', () => {
  const output = normalizeExplanationMarkdown(
    '**译文：**\n**第一段译文。**\n\n**第二段译文。**\n\n- **phrase**：说明',
    'PASSAGE'
  );
  assert.equal(output, '**译文：**\n第一段译文。\n\n第二段译文。\n\n- **phrase**：说明');
});

function createSyntheticTextImage(width, height, lineBands) {
  const data = new Uint8ClampedArray(width * height * 4);
  data.fill(255);
  for (const [top, bottom] of lineBands) {
    for (let x = 8; x < width - 8; x += 14) {
      const glyphWidth = Math.min(8, width - 8 - x);
      for (let y = top; y <= bottom; y += 1) {
        for (let glyphX = x; glyphX < x + glyphWidth; glyphX += 1) {
          const index = (y * width + glyphX) * 4;
          data[index] = 20;
          data[index + 1] = 20;
          data[index + 2] = 20;
        }
      }
    }
  }
  return { data, width, height };
}

test('宽幅两行 OCR 区域不会再误判为单行', () => {
  const image = createSyntheticTextImage(520, 92, [[14, 30], [54, 70]]);
  const analysis = analyzeTextLines(image, image.width, image.height);
  assert.equal(analysis.lineCount, 2);
  const selected = chooseOcrPageSegmentation(image, image.width, image.height, {
    SINGLE_LINE: 'single-line',
    SINGLE_BLOCK: 'single-block',
    AUTO: 'auto',
  });
  assert.equal(selected.mode, 'single-block');
});

test('明确的单行 OCR 区域仍使用单行模式', () => {
  const image = createSyntheticTextImage(420, 64, [[20, 38]]);
  const selected = chooseOcrPageSegmentation(image, image.width, image.height, {
    SINGLE_LINE: 'single-line',
    SINGLE_BLOCK: 'single-block',
    AUTO: 'auto',
  });
  assert.equal(selected.analysis.lineCount, 1);
  assert.equal(selected.mode, 'single-line');
});

test('网页 OCR 使用 Win+Shift+Y，不再占用扩展快捷键槽', () => {
  assert.equal(manifest.commands['start-page-ocr'], undefined);
  assert.equal(manifest.commands['translate-selection-direct'], undefined);
  assert.equal(manifest.commands._execute_action.suggested_key.default, 'Ctrl+Shift+X');
  assert.equal(isPageOcrShortcut({ code: 'KeyY', shiftKey: true, metaKey: true }, 'Win32'), true);
  assert.equal(isPageOcrShortcut({ code: 'KeyY', shiftKey: true, metaKey: false }, 'Win32'), false);
  assert.equal(isPageOcrShortcut({ code: 'KeyY', shiftKey: true, metaKey: true, repeat: true }, 'Win32'), false);
  assert.equal(isPageOcrShortcut({ code: 'KeyY', shiftKey: true, metaKey: true }, 'MacIntel'), false);
});

test('多行 OCR 会生成互不重叠且保持顺序的逐行识别区域', () => {
  const image = createSyntheticTextImage(520, 110, [[10, 25], [45, 61], [82, 98]]);
  const analysis = analyzeTextLines(image, image.width, image.height);
  const regions = getTextLineRegions(analysis, image.width, image.height);
  assert.equal(regions.length, 3);
  assert.equal(regions.every((region) => region.width === image.width && region.height > 0), true);
  assert.equal(regions[0].top + regions[0].height <= regions[1].top, true);
  assert.equal(regions[1].top + regions[1].height <= regions[2].top, true);
  assert.equal(regions[0].textTop <= 10 && regions[0].textBottom >= 26, true);
  assert.equal(regions[2].textTop <= 82 && regions[2].textBottom >= 99, true);
});

test('单行或行数过多时不会强行拆分 OCR', () => {
  const oneLine = createSyntheticTextImage(420, 64, [[20, 38]]);
  const oneLineAnalysis = analyzeTextLines(oneLine, oneLine.width, oneLine.height);
  assert.deepEqual(getTextLineRegions(oneLineAnalysis, oneLine.width, oneLine.height), []);

  const manyBands = Array.from({ length: 13 }, (_, index) => [index * 7 + 1, index * 7 + 4]);
  const manyLines = createSyntheticTextImage(420, 96, manyBands);
  const manyLineAnalysis = analyzeTextLines(manyLines, manyLines.width, manyLines.height);
  assert.deepEqual(getTextLineRegions(manyLineAnalysis, manyLines.width, manyLines.height), []);
});

test('划词按钮在四角及窄窗口内保持可见，弹跳时也不越界或重叠', () => {
  for (const viewportWidth of [180, 320, 1280]) {
    const viewportHeight = 240;
    for (const x of [0, 5, viewportWidth / 2, viewportWidth - 1]) {
      for (const y of [0, 5, viewportHeight / 2, viewportHeight - 1]) {
        for (const dxs of [[0], [-44, 44], [-50, 50, 0]]) {
          for (const dy of [-50, 50]) {
            const offsets = dxs.map((dx) => ({ dx, dy }));
            const origin = calculateTriggerOrigin({ x, y, offsets, viewportWidth, viewportHeight });
            for (const factor of [0, 1, 1.08]) {
              for (const offset of offsets) {
                const cx = origin.x + offset.dx * factor;
                const cy = origin.y + offset.dy * factor;
                assert.ok(cx >= 26 && cx <= viewportWidth - 26);
                assert.ok(cy >= 26 && cy <= viewportHeight - 26);
              }
            }
            const centers = dxs.map((dx) => origin.x + dx).sort((a, b) => a - b);
            for (let i = 1; i < centers.length; i++) assert.ok(centers[i] - centers[i - 1] >= 44);
          }
        }
      }
    }
  }
});

test('外部查词：整理 PDF 选区中的换行和行尾断词', () => {
  assert.equal(normalizeSelectionText('  inter-\nnational\r\nlaw  '), 'international law');
  assert.equal(normalizeSelectionText('well-\nKnown'), 'well- Known');
  assert.equal(normalizeSelectionText('a\n\n  b'), 'a b');
  assert.equal(normalizeSelectionText(null), '');
});

test('外部查词：解析选区坐标，忽略旧版未替换的占位符', () => {
  assert.deepEqual(parseScreenRect('100,200,50,-20'), { left: 100, top: 180, right: 150, bottom: 200 });
  assert.equal(parseScreenRect('${selectionPosition}'), null);
  assert.equal(parseScreenRect('1,2,3'), null);
  assert.equal(parseScreenRect(''), null);
});

test('外部查词：解析启动参数', () => {
  const request = parseLookupParams('?mode=en&rect=1%2C2%2C3%2C4&title=A%20Book.pdf&page=12&text=hello%20%26%20world');
  assert.equal(request.mode, 'EN');
  assert.equal(request.text, 'hello & world');
  assert.equal(request.title, 'A Book.pdf');
  assert.equal(request.page, 12);
  assert.deepEqual(request.anchor, { left: 1, top: 2, right: 4, bottom: 6 });
  const fallback = parseLookupParams('?text=x&page=abc');
  assert.equal(fallback.mode, 'ZH');
  assert.equal(fallback.title, 'SumatraPDF');
  assert.equal(fallback.page, null);
  assert.equal(fallback.anchor, null);
  assert.equal(parseLookupParams(`?text=${'a'.repeat(20_001)}`).tooLong, true);
});

test('外部查词：窗口放在选区下方，空间不足时换到上方并保持在屏幕内', () => {
  const screen = { left: 0, top: 0, width: 1920, height: 1040 };
  const size = { width: 460, height: 520 };
  const below = computeLookupWindowBounds({ anchor: { left: 300, top: 100, right: 400, bottom: 120 }, size, screen });
  assert.deepEqual(below, { left: 300, top: 132, width: 460, height: 520 });

  const above = computeLookupWindowBounds({ anchor: { left: 1800, top: 900, right: 1850, bottom: 920 }, size, screen });
  assert.equal(above.top, 900 - 12 - 520);
  assert.equal(above.left, 1920 - 460);

  // 150% 缩放：物理像素换算为 DIP。
  const scaled = computeLookupWindowBounds({ anchor: { left: 600, top: 300, right: 660, bottom: 330 }, scale: 1.5, size, screen });
  assert.deepEqual([scaled.left, scaled.top], [400, 232]);

  const cramped = computeLookupWindowBounds({ anchor: { left: 10, top: 400, right: 20, bottom: 420 }, size, screen: { left: 0, top: 0, width: 800, height: 600 } });
  assert.ok(cramped.top >= 0 && cramped.top + cramped.height <= 600);

  const centered = computeLookupWindowBounds({ anchor: null, size: null, screen });
  assert.deepEqual(centered, { left: 730, top: 260, width: 460, height: 520 });

  const secondMonitor = computeLookupWindowBounds({ anchor: { left: -500, top: 50, right: -400, bottom: 70 }, size, screen: { left: -1920, top: 0, width: 1920, height: 1040 } });
  assert.equal(secondMonitor.left, -500);
});

test('单词和短语附带所在句子，段落与无关上下文不发送', () => {
  const sentence = 'The decision became a pivot for the company.';
  const payload = buildExplanationUserPayload('WORD', 'pivot', 'SELECTION', sentence);
  assert.equal(payload.context, sentence);
  assert.equal(buildExplanationUserPayload('PASSAGE', sentence, 'SELECTION', sentence).context, undefined);
  assert.equal(normalizeContext('pivot', 'pivot', 'WORD'), '');
  assert.equal(normalizeContext('Something unrelated here.', 'pivot', 'WORD'), '');
  const long = `${'a '.repeat(400)}pivot ${'b '.repeat(400)}`;
  const trimmed = normalizeContext(long, 'pivot', 'WORD');
  assert.ok(trimmed.length <= 600 && trimmed.includes('pivot'));
  assert.notEqual(
    buildCacheKey('m', 'ZH', 'WORD', 'pivot', 'SELECTION', sentence),
    buildCacheKey('m', 'ZH', 'WORD', 'pivot', 'SELECTION', 'Turn the pivot slowly.'),
  );
  assert.ok(getOutputTokenLimit('WORD', 'pivot', true) > getOutputTokenLimit('WORD', 'pivot', false));
});

test('解释缓存可以导出并在后台重启后恢复，过期条目不恢复', () => {
  const cache = new ExpiringLruCache(3, 1000);
  cache.set('a', 'A', 0);
  cache.set('b', 'B', 900);
  const restored = new ExpiringLruCache(3, 1000);
  restored.restore(JSON.parse(JSON.stringify(cache.serialize(950))), 1200);
  assert.equal(restored.get('a', 1200), null);
  assert.equal(restored.get('b', 1200), 'B');
  restored.restore([['bad'], null, ['c', { value: 1, savedAt: 1 }]], 1200);
  assert.equal(restored.entries.size, 1);
});

test('Markdown：列表里的斜体、乘号、行内代码和有序列表都能正确渲染', () => {
  assert.equal(parseMarkdown('* item *em* here'), '<ul><li>item <em>em</em> here</li></ul>');
  assert.equal(parseMarkdown('2 * 3 * 4 and a*b'), '<p>2 * 3 * 4 and a*b</p>');
  assert.equal(parseMarkdown('`a*b*c` *x*'), '<p><code>a*b*c</code> <em>x</em></p>');
  assert.equal(parseMarkdown('1. one\n2. two'), '<ol><li>one</li><li>two</li></ol>');
  assert.equal(parseMarkdown('<img src=x onerror=alert(1)>'), '<p>&lt;img src=x onerror=alert(1)&gt;</p>');
  assert.equal(
    parseMarkdown('/x/\n\n**本句：** n. 关键\n\n\nn. 枢轴'),
    '<p>/x/</p><p class="we-in-context we-gap"><strong>本句：</strong> n. 关键</p><p class="we-gap">n. 枢轴</p>',
  );
  assert.equal(
    parseMarkdown('| a | b |\n|---|---|\n| **1** | 2 |'),
    '<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td><strong>1</strong></td><td>2</td></tr></tbody></table>',
  );
});

test('右键菜单与选词快捷键已声明，快捷键与 SumatraPDF 一致', () => {
  assert.ok(manifest.permissions.includes('contextMenus'));
  assert.equal(manifest.commands['explain-selection'].suggested_key.default, 'Alt+Q');
  assert.equal(manifest.commands['explain-selection-en'].suggested_key.default, 'Alt+W');
  assert.ok(Object.values(manifest.commands).filter((command) => command.suggested_key).length <= 4);
});

process.stdout.write(`\n${passed} 项回归测试全部通过。\n`);
