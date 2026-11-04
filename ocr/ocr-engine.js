// ============================================================
//  ocr-engine.js — 本地 Tesseract OCR 引擎（PDF 阅读器与网页 OCR 共用）
//  负责：按需创建 Worker → 逐行 / 整块识别 → 超时重试 → 空闲后释放
// ============================================================

import Tesseract from '../pdf/vendor/ocr/tesseract.esm.min.js';
import '../ocr-layout.js';

const { inspectCanvasTextLayout, normalizeOcrText } = globalThis.WordExplainerOcrLayout;

const OCR_ROOT = new URL('../pdf/vendor/ocr/', import.meta.url).href;
// Chrome 扩展固定使用已校验的 SIMD LSTM 核心，避免旧版 Relaxed SIMD 截断文件的缓存与自动选择。
const OCR_CORE_URL = new URL('core/tesseract-core-simd-lstm.wasm.js', OCR_ROOT).href;
const DEFAULT_IDLE_TIMEOUT_MS = 180_000;
const DEFAULT_RECOGNITION_TIMEOUT_MS = 60_000;
const MAX_LINE_CANVAS_DIMENSION = 3200;

export function formatOcrError(error, fallback) {
  const candidates = [
    typeof error === 'string' ? error : '',
    typeof error?.message === 'string' ? error.message : '',
    typeof error?.error?.message === 'string' ? error.error.message : '',
    typeof error?.reason === 'string' ? error.reason : '',
  ];
  const message = candidates.find((value) => value.trim())?.trim();
  if (message) return message.slice(0, 600);
  try {
    const serialized = JSON.stringify(error);
    if (serialized && serialized !== '{}') return serialized.slice(0, 600);
  } catch (_) {}
  return fallback;
}

export function releaseCanvas(canvas) {
  if (!canvas) return;
  canvas.width = 0;
  canvas.height = 0;
}

export { normalizeOcrText };

/**
 * @param {object} [options]
 * @param {string} [options.logTag]  控制台错误前缀
 * @param {(message: object) => void} [options.logger]  Tesseract 进度回调
 * @param {() => void} [options.onIdle]  Worker 因空闲被释放后调用
 */
export function createOcrEngine(options = {}) {
  const {
    logTag = '[Word Explainer OCR]',
    logger,
    onIdle,
    idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
    recognitionTimeoutMs = DEFAULT_RECOGNITION_TIMEOUT_MS,
  } = options;

  let workerPromise = null;
  let worker = null;
  let idleTimer = null;
  let queue = Promise.resolve();

  function clearIdleTimer() {
    clearTimeout(idleTimer);
    idleTimer = null;
  }

  function getWorker() {
    clearIdleTimer();
    if (workerPromise) return workerPromise;
    const { createWorker, OEM, PSM } = Tesseract;
    workerPromise = createWorker('eng', OEM.LSTM_ONLY, {
      workerPath: new URL('worker.min.js', OCR_ROOT).href,
      corePath: OCR_CORE_URL,
      langPath: new URL('lang', OCR_ROOT).href,
      workerBlobURL: false,
      cacheMethod: 'none',
      gzip: true,
      ...(logger ? { logger } : {}),
      errorHandler: (error) => {
        console.error(logTag, formatOcrError(error, 'Tesseract Worker 返回了未知错误'));
      },
    }).then(async (created) => {
      worker = created;
      await created.setParameters({
        tessedit_pageseg_mode: PSM.AUTO,
        preserve_interword_spaces: '1',
        user_defined_dpi: '300',
      });
      return created;
    }).catch((error) => {
      workerPromise = null;
      worker = null;
      throw new Error(formatOcrError(error, '无法启动本地 OCR 引擎'));
    });
    return workerPromise;
  }

  async function terminate(expectedWorker = null) {
    clearIdleTimer();
    const target = expectedWorker || worker;
    if (!expectedWorker || worker === expectedWorker) {
      worker = null;
      workerPromise = null;
    }
    try { await target?.terminate(); } catch (_) {}
  }

  function scheduleShutdown() {
    clearIdleTimer();
    idleTimer = setTimeout(async () => {
      idleTimer = null;
      await terminate();
      onIdle?.();
    }, idleTimeoutMs);
  }

  async function recognizeByLayout(activeWorker, canvas) {
    const { PSM } = Tesseract;
    const layout = inspectCanvasTextLayout(canvas, PSM);
    if (layout.lineRegions.length >= 2) {
      const lineTexts = [];
      for (const region of layout.lineRegions) {
        const lineCanvas = createLineCanvas(canvas, region);
        try {
          await activeWorker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_LINE });
          const result = await activeWorker.recognize(lineCanvas);
          lineTexts.push(normalizeOcrLine(result?.data?.text || ''));
        } finally {
          releaseCanvas(lineCanvas);
        }
      }
      const recognizedLines = lineTexts.filter(Boolean);
      if (recognizedLines.length >= Math.ceil(layout.lineRegions.length * 0.6)) {
        return recognizedLines.join('\n');
      }
    }

    await activeWorker.setParameters({ tessedit_pageseg_mode: layout.mode });
    const result = await activeWorker.recognize(canvas);
    return result?.data?.text || '';
  }

  async function recognizeWithRecovery(canvas, onRetry) {
    let lastError;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let activeWorker = null;
      try {
        activeWorker = await getWorker();
        return await withTimeout(recognizeByLayout(activeWorker, canvas), recognitionTimeoutMs);
      } catch (error) {
        lastError = error;
        // 超时或 Worker 崩溃后必须重建，否则卡住的任务会阻塞后续识别。
        await terminate(activeWorker);
        onRetry?.(attempt, error);
      }
    }
    throw lastError || new Error('OCR 识别失败');
  }

  /**
   * 识别画布中的英文文字，返回规范化后的文本。同一个引擎内的请求按顺序执行，
   * 避免逐行识别时的 setParameters 互相干扰。
   */
  function recognize(canvas, { onRetry } = {}) {
    const run = queue.then(async () => {
      clearIdleTimer();
      try {
        return normalizeOcrText(await recognizeWithRecovery(canvas, onRetry));
      } finally {
        scheduleShutdown();
      }
    });
    queue = run.catch(() => {});
    return run;
  }

  return {
    recognize,
    shutdown: () => terminate(),
  };
}

function createLineCanvas(sourceCanvas, region) {
  const textHeight = Math.max(1, region.textBottom - region.textTop);
  const boost = Math.max(1, Math.min(2.5, 48 / textHeight));
  const dimensionLimit = MAX_LINE_CANVAS_DIMENSION / Math.max(region.width, region.height);
  const scale = Math.max(1, Math.min(boost, dimensionLimit));
  return globalThis.WordExplainerOcrLayout.drawOcrCrop(
    sourceCanvas,
    { x: region.left, y: region.top, width: region.width, height: region.height },
    {
      width: Math.max(1, Math.round(region.width * scale)),
      height: Math.max(1, Math.round(region.height * scale)),
    }
  );
}

function normalizeOcrLine(text) {
  return String(text).replace(/[\r\n\t ]+/g, ' ').trim();
}

function withTimeout(promise, timeoutMs) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('OCR 识别超时')), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
