(async function () {
  'use strict';
  const status = document.getElementById('translation-status');
  const key = location.hash.slice(1);
  history.replaceState(null, '', location.pathname);
  try {
    if (!/^quick-translation-[\w-]+$/.test(key)) throw new Error('请从插件输入框提交翻译');
    const stored = await chrome.storage.session.get(key);
    await chrome.storage.session.remove(key);
    const result = await window.__wordExplainer.translateText(stored[key]);
    if (!result.ok) throw new Error(result.message);
    status.hidden = true;
  } catch (error) {
    status.textContent = error?.message || '无法打开翻译框，请重新提交';
  }
})();
