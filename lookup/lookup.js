// 外部程序查词窗口：Windows 启动器用 Chrome 应用窗口打开本页，
// 本页把窗口移到选区旁边，并用与网页划词相同的解释框显示结果。
(async function () {
  'use strict';

  const { computeLookupWindowBounds, normalizeWindowSize, parseLookupParams } = WordExplainerLookupCore;
  const SIZE_KEY = 'lookupWindowSize';
  const TAB_ID_KEY = 'lookupTabId';
  const messageEl = document.getElementById('lookup-message');
  const request = parseLookupParams(location.search);
  let currentTabId = null;
  let placementSettled = false;

  // 解释框在本窗口中铺满整个页面；拖动、缩放和固定由窗口本身负责。
  const FULL_WINDOW_CSS = `
    .we-popover {
      position: fixed !important;
      inset: 0 !important;
      width: auto !important;
      height: auto !important;
      max-width: none !important;
      max-height: none !important;
      min-width: 0 !important;
      min-height: 0 !important;
      display: flex !important;
      flex-direction: column !important;
      border: none !important;
      border-radius: 0 !important;
      box-shadow: none !important;
      transform: none !important;
      animation: none !important;
    }
    .we-popover .we-body {
      flex: 1 1 auto !important;
      min-height: 0 !important;
      max-height: none !important;
      width: 100% !important;
    }
    .we-header { cursor: default !important; border-radius: 0 !important; }
    .we-pin, .we-resize-handle { display: none !important; }
  `;

  function showMessage(title, detail = '', note = '') {
    messageEl.replaceChildren();
    const strong = document.createElement('strong');
    strong.textContent = title;
    messageEl.append(strong);
    if (detail) messageEl.append(document.createTextNode(detail));
    if (note) {
      const small = document.createElement('small');
      small.textContent = note;
      messageEl.append(small);
    }
    messageEl.hidden = false;
  }

  // 关闭的是本页所在的标签页：在独立的应用窗口中等于关闭窗口；
  // 万一本页是在普通浏览器窗口中打开的，也不会连带关闭其他标签页。
  function closeWindow() {
    if (currentTabId !== null) {
      chrome.tabs.remove(currentTabId).catch(() => window.close());
    } else {
      window.close();
    }
  }

  function getScreenArea() {
    return {
      left: Number.isFinite(screen.availLeft) ? screen.availLeft : 0,
      top: Number.isFinite(screen.availTop) ? screen.availTop : 0,
      width: screen.availWidth || screen.width || 1280,
      height: screen.availHeight || screen.height || 800,
    };
  }

  async function placeWindow() {
    const tab = await chrome.tabs.getCurrent();
    currentTabId = tab?.id ?? null;

    // 同一时间只保留一个查词窗口：新窗口出现后关闭上一个。
    try {
      const stored = await chrome.storage.session.get(TAB_ID_KEY);
      await chrome.storage.session.set({ [TAB_ID_KEY]: currentTabId });
      const previousId = stored?.[TAB_ID_KEY];
      if (Number.isInteger(previousId) && previousId !== currentTabId) {
        chrome.tabs.remove(previousId).catch(() => {});
      }
    } catch (_) {}

    // 只移动启动器打开的独立应用窗口，绝不改动用户的普通浏览器窗口。
    const current = await chrome.windows.getCurrent();
    if (current.type === 'normal') return false;

    const { [SIZE_KEY]: storedSize } = await chrome.storage.local.get(SIZE_KEY);
    const bounds = computeLookupWindowBounds({
      anchor: request.anchor,
      scale: window.devicePixelRatio || 1,
      size: storedSize,
      screen: getScreenArea(),
    });
    await chrome.windows.update(current.id, { ...bounds, focused: true });
    return true;
  }

  // 用户手动调整过的窗口大小会用于下一次查词。
  function rememberWindowSize() {
    let timer = null;
    window.addEventListener('resize', () => {
      if (!placementSettled) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        const size = normalizeWindowSize({ width: window.outerWidth, height: window.outerHeight }, getScreenArea());
        chrome.storage.local.set({ [SIZE_KEY]: size }).catch(() => {});
      }, 400);
    });
  }

  // 解释框被关闭（× 或 Esc）后关闭整个窗口。框内再次划词会原地替换，不会触发关闭。
  function closeWhenPopoverDismissed(shadowRoot) {
    let closeTimer = null;
    const hasPopover = () => !!shadowRoot.querySelector('.we-popover');
    new MutationObserver(() => {
      clearTimeout(closeTimer);
      if (!hasPopover()) closeTimer = setTimeout(() => { if (!hasPopover()) closeWindow(); }, 150);
    }).observe(shadowRoot, { childList: true });
  }

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !messageEl.hidden) closeWindow();
  });

  let ownWindow = false;
  try {
    ownWindow = await placeWindow();
  } catch (_) {
    // 定位失败不影响查词，窗口留在 Chrome 默认位置。
  }
  if (ownWindow) {
    setTimeout(() => { placementSettled = true; }, 800);
    rememberWindowSize();
  }

  if (!request.text) {
    showMessage('没有收到选中的文字', '请先在 PDF 中选中单词或句子，再使用右键菜单或快捷键查词。', '按 Esc 关闭');
    return;
  }
  if (request.tooLong) {
    showMessage('选中的文字太长', '一次最多解释 20,000 个字符，请分段选择。', '按 Esc 关闭');
    return;
  }

  const api = window.__wordExplainer;
  const host = document.getElementById('we-extension-root');
  if (!api || !host?.shadowRoot) {
    showMessage('插件界面没有正常载入', '请在扩展管理页重新加载插件后再试。');
    return;
  }

  const style = document.createElement('style');
  style.textContent = FULL_WINDOW_CSS;
  host.shadowRoot.append(style);

  await api.ready;
  const result = api.explainText(request.text, {
    mode: request.mode,
    ignoreEnabledSwitch: true,
    context: request.text,
    source: {
      kind: 'pdf',
      title: request.title,
      url: '',
      documentId: request.title,
      page: request.page,
    },
  });
  if (!result?.ok) {
    showMessage('无法解释', result?.message || '未知错误');
    return;
  }
  document.title = `${request.text.slice(0, 40)} · 划词解释`;
  closeWhenPopoverDismissed(host.shadowRoot);
})();
