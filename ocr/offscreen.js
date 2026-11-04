// 后台 Offscreen 文档：为网页区域 OCR 提供本地 Tesseract 识别。
import { createOcrEngine, formatOcrError, releaseCanvas } from './ocr-engine.js';

const engine = createOcrEngine({
  logTag: '[Word Explainer OCR]',
  // 空闲释放 Worker 后通知后台关闭 Offscreen 文档，归还内存。
  onIdle: () => chrome.runtime.sendMessage({ type: 'OCR_OFFSCREEN_IDLE' }).catch(() => {}),
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.target !== 'ocr-offscreen' || message?.type !== 'OCR_OFFSCREEN_RECOGNIZE') return;
  recognizeImage(message.imageDataUrl)
    .then((text) => sendResponse({ ok: true, text }))
    .catch((error) => sendResponse({
      ok: false,
      error: formatOcrError(error, '本地 OCR 识别失败'),
    }));
  return true;
});

async function recognizeImage(imageDataUrl) {
  const image = await loadImage(imageDataUrl);
  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const context = canvas.getContext('2d', { alpha: false });
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, 0, 0);
  image.src = '';

  try {
    return await engine.recognize(canvas);
  } finally {
    releaseCanvas(canvas);
  }
}

function loadImage(dataUrl) {
  return new Promise((resolve, reject) => {
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) {
      reject(new Error('OCR 图片格式无效'));
      return;
    }
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('无法读取 OCR 图片'));
    image.src = dataUrl;
  });
}
