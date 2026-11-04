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
  normalizeModel,
} = require('../background-core.js');
const {
  analyzeTextLines,
  calculateOcrCropSize,
  chooseOcrPageSegmentation,
  getTextLineRegions,
  mapRegionToSource,
  normalizeOcrText,
} = require('../ocr-layout.js');
const {
  escapeHtml,
  normalizeExplanationMarkdown,
  parseMarkdown,
} = require('../output-formatting.js');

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

test('Markdown 行内格式不跨行，未闭合的粗体不会吞掉后续段落', () => {
  assert.equal(
    parseMarkdown('**未闭合\n下一段 **粗体**'),
    '<p>**未闭合</p><p>下一段 <strong>粗体</strong></p>'
  );
  assert.equal(parseMarkdown('* 列表项\n* 第二项'), '<ul><li>列表项</li><li>第二项</li></ul>');
  assert.equal(parseMarkdown('2 * 3 * 4'), '<p>2 * 3 * 4</p>');
  assert.equal(parseMarkdown('<img src=x onerror=alert(1)>'), '<p>&lt;img src=x onerror=alert(1)&gt;</p>');
  assert.equal(escapeHtml(`a"b'c`), 'a&quot;b&#39;c');
});

test('Markdown 表格保留空单元格，列不会错位', () => {
  const html = parseMarkdown('| a | b | c |\n|---|---|---|\n| 1 |  | 3 |\n');
  assert.equal(html.includes('<tr><td>1</td><td></td><td>3</td></tr>'), true);
});

test('模型设置统一规范化，旧版 reasoner 迁移到 V4 Pro', () => {
  assert.equal(normalizeModel('deepseek-v4-pro'), 'deepseek-v4-pro');
  assert.equal(normalizeModel('deepseek-reasoner'), 'deepseek-v4-pro');
  assert.equal(normalizeModel('deepseek-v4-flash'), 'deepseek-v4-flash');
  assert.equal(normalizeModel(undefined), 'deepseek-v4-flash');
  assert.equal(normalizeModel('gpt-x'), 'deepseek-v4-flash');
});

test('OCR 裁剪尺寸放大小图、限制大图像素，区域映射不越界', () => {
  const small = calculateOcrCropSize(300, 60);
  assert.deepEqual(small, { width: 600, height: 120 });
  const huge = calculateOcrCropSize(5000, 4000, 6_000_000);
  assert.ok(huge.width <= 3200 && huge.height <= 3200);
  assert.ok(huge.width * huge.height <= 6_000_000 * 1.01);

  // 2 倍设备像素比的截图
  const mapped = mapRegionToSource({ left: 10, top: 20, width: 100, height: 50 }, 2000, 1200, 1000, 600);
  assert.deepEqual(mapped, { x: 20, y: 40, width: 200, height: 100 });
  const edge = mapRegionToSource({ left: 990, top: 590, width: 50, height: 50 }, 2000, 1200, 1000, 600);
  assert.ok(edge.x + edge.width <= 2000 && edge.y + edge.height <= 1200);
});

test('OCR 文本规范化合并空白并压缩多余空行', () => {
  assert.equal(normalizeOcrText(' Hello \t world \r\n\n\n\nNext   line '), 'Hello world\n\nNext line');
  assert.equal(normalizeOcrText(undefined), '');
});

test('内容脚本在 content.js 之前载入全部依赖', () => {
  const scripts = manifest.content_scripts[0].js;
  assert.equal(scripts.at(-1), 'content.js');
  for (const dependency of ['positioning.js', 'ocr-layout.js', 'output-formatting.js', 'shortcuts.js', 'theme.js']) {
    assert.ok(scripts.includes(dependency), dependency);
  }
});

process.stdout.write(`\n${passed} 项回归测试全部通过。\n`);
