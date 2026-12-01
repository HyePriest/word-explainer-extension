const DEFAULT_MODEL = 'deepseek-v4-flash';

const toggle = document.getElementById('toggle');
const statusText = document.getElementById('status-text');
const modelSelect = document.getElementById('model');
const modelStatus = document.getElementById('model-status');
const themeSelect = document.getElementById('theme');
const themeStatus = document.getElementById('theme-status');
const apiKeyInput = document.getElementById('api-key');
const keyStatus = document.getElementById('key-status');
const showQuickSaveToggle = document.getElementById('show-quick-save');
const ocrStatus = document.getElementById('ocr-status');
const settingsDetails = document.getElementById('settings');
const setupBanner = document.getElementById('setup-banner');

function setStatus(element, message, type = '') {
  element.textContent = message;
  element.className = `status${type ? ` ${type}` : ''}`;
}

let themePreference = 'system';
WordExplainerTheme.subscribe(({ preference }) => {
  themePreference = preference;
  themeSelect.value = preference;
});
WordExplainerTheme.ready.then((loaded) => {
  themeSelect.disabled = false;
  if (!loaded) setStatus(themeStatus, '读取外观设置失败，可重新选择', 'error');
});

themeSelect.addEventListener('change', async () => {
  const preference = themeSelect.value;
  themeSelect.disabled = true;
  setStatus(themeStatus, '');
  try {
    await WordExplainerTheme.setPreference(preference);
  } catch (_) {
    themeSelect.value = themePreference;
    setStatus(themeStatus, '保存外观设置失败，请重试', 'error');
  } finally {
    themeSelect.disabled = false;
  }
});

chrome.storage.local.get({ enabled: true, model: DEFAULT_MODEL, apiKey: '', showQuickSave: false }, ({ enabled, model, apiKey, showQuickSave }) => {
  toggle.checked = enabled !== false;
  statusText.textContent = toggle.checked ? '已开启' : '已关闭';
  showQuickSaveToggle.checked = !!showQuickSave;

  const normalizedModel = model === 'deepseek-v4-pro' || model === 'deepseek-reasoner'
    ? 'deepseek-v4-pro'
    : DEFAULT_MODEL;
  modelSelect.value = normalizedModel;
  if (model !== normalizedModel) chrome.storage.local.set({ model: normalizedModel });

  updateKeyState(apiKey);
});


function updateKeyState(apiKey) {
  apiKeyInput.placeholder = apiKey ? `已保存 ····${apiKey.slice(-4)}` : 'sk-...';
  setupBanner.hidden = !!apiKey;
}

function openKeySettings() {
  settingsDetails.open = true;
  apiKeyInput.focus();
  settingsDetails.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

document.getElementById('setup-open').addEventListener('click', openKeySettings);

document.getElementById('toggle-key-visibility').addEventListener('click', () => {
  apiKeyInput.type = apiKeyInput.type === 'password' ? 'text' : 'password';
  apiKeyInput.focus();
});
apiKeyInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.isComposing) document.getElementById('save-key').click();
});

document.getElementById('app-version').textContent = `Word Explainer ${chrome.runtime.getManifest().version}`;

// ---- 快捷键列表：读取浏览器里实际生效的绑定 ----
const isEdge = (navigator.userAgentData?.brands || []).some((brand) => /Edge/i.test(brand.brand)) || /Edg\//.test(navigator.userAgent);
const COMMAND_LABELS = {
  _execute_action: '打开本窗口',
  'explain-selection': '解释选中文字（中文）',
  'explain-selection-en': '解释选中文字（英英）',
};

function renderShortcut(label, shortcut) {
  const item = document.createElement('li');
  const name = document.createElement('span');
  name.textContent = label;
  const key = document.createElement('kbd');
  key.textContent = shortcut || '未设置';
  if (!shortcut) key.className = 'unset';
  item.append(name, key);
  return item;
}

chrome.commands.getAll().then((commands) => {
  const list = document.getElementById('shortcut-list');
  const items = commands
    .filter((command) => COMMAND_LABELS[command.name])
    .map((command) => renderShortcut(COMMAND_LABELS[command.name], command.shortcut));
  const menuHint = renderShortcut('选中文字后右键', '');
  menuHint.lastChild.replaceWith(Object.assign(document.createElement('span'), { className: 'sub', textContent: '“划词解释：…”菜单' }));
  items.push(menuHint);
  if (/^Win/i.test(navigator.userAgentData?.platform || navigator.platform || '')) {
    items.push(renderShortcut('网页区域 OCR', 'Win+Shift+Y'));
  }
  list.replaceChildren(...items);
}).catch(() => {});

document.getElementById('edit-shortcuts').addEventListener('click', (event) => {
  event.preventDefault();
  chrome.tabs.create({ url: isEdge ? 'edge://extensions/shortcuts' : 'chrome://extensions/shortcuts' });
  window.close();
});

chrome.runtime.sendMessage({ type: 'VOCAB_LIST' }).then((response) => {
  const count = response?.ok ? response.result?.entries?.length : null;
  if (Number.isInteger(count) && count > 0) {
    document.getElementById('vocabulary-count').textContent = `${count} 个单词`;
  }
}).catch(() => {});

showQuickSaveToggle.addEventListener('change', async () => {
  await chrome.storage.local.set({ showQuickSave: showQuickSaveToggle.checked });
});

toggle.addEventListener('change', async () => {
  const enabled = toggle.checked;
  await chrome.storage.local.set({ enabled });
  statusText.textContent = enabled ? '已开启' : '已关闭';
});

modelSelect.addEventListener('change', async () => {
  const model = modelSelect.value;
  await chrome.storage.local.set({ model });
  setStatus(modelStatus, model === 'deepseek-v4-pro' ? '已切换为 V4 Pro' : '已切换为 V4 Flash', 'success');
});

document.getElementById('save-key').addEventListener('click', async () => {
  const key = apiKeyInput.value.trim();
  if (!key.startsWith('sk-')) {
    setStatus(keyStatus, '格式错误，应以 sk- 开头', 'error');
    return;
  }

  await chrome.storage.local.set({ apiKey: key });
  apiKeyInput.value = '';
  apiKeyInput.type = 'password';
  updateKeyState(key);
  setStatus(keyStatus, 'API Key 已保存', 'success');
});

document.getElementById('clear-key').addEventListener('click', async () => {
  await chrome.storage.local.remove('apiKey');
  apiKeyInput.value = '';
  updateKeyState('');
  setStatus(keyStatus, 'API Key 已删除');
});

document.getElementById('open-pdf-reader').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('pdf/reader.html') });
  window.close();
});

document.getElementById('open-vocabulary').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('vocabulary/index.html') });
  window.close();
});

document.getElementById('start-page-ocr').addEventListener('click', async () => {
  if (!toggle.checked) {
    setStatus(ocrStatus, '请先开启划词解释', 'error');
    return;
  }
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) throw new Error('没有找到当前页面');
    const extensionRoot = chrome.runtime.getURL('');
    const isExtensionPage = tab.url?.startsWith(extensionRoot);
    const message = {
      type: 'START_PAGE_OCR_V3',
      targetUrl: isExtensionPage ? (tab.url || '') : '',
      ocrProtocol: 3,
    };
    let response;
    if (isExtensionPage) {
      response = await chrome.runtime.sendMessage(message);
    } else {
      // 只发给顶层页面，避免页面里的每个 iframe 都弹出一层 OCR 遮罩。
      try { response = await chrome.tabs.sendMessage(tab.id, message, { frameId: 0 }); } catch (_) {}
      if (response?.ocrProtocol !== 3) {
        try {
          const injection = await chrome.runtime.sendMessage({
            type: 'INJECT_CONTENT_SCRIPT',
            tabId: tab.id,
          });
          if (!injection?.ok) throw new Error(injection?.error || '无法在当前页面启动插件');
          response = await chrome.tabs.sendMessage(tab.id, message, { frameId: 0 });
        } catch (error) {
          throw new Error(`当前页面无法启动区域 OCR：${formatError(error)}`);
        }
      }
    }
    if (!response?.ok || response.ocrProtocol !== 3) {
      throw new Error(response?.message || '当前页面无法启动区域 OCR');
    }
    window.close();
  } catch (error) {
    setStatus(ocrStatus, formatError(error) || '当前页面无法使用区域 OCR', 'error');
  }
});

function formatError(error) {
  const message = typeof error === 'string' ? error : error?.message;
  if (message && /Cannot access|chrome:\/\/|extensions gallery|Web Store|Missing host permission/i.test(message)) {
    return '浏览器禁止插件在这个页面运行。Chrome 内置页、应用商店和其他扩展页面不能使用区域 OCR';
  }
  if (message && /file:\/\/|file URL/i.test(message)) {
    return '本地文件需要先在扩展详情中开启“允许访问文件网址”';
  }
  if (message) return message;
  try {
    const text = String(error);
    return text === '[object Object]' ? '浏览器拒绝了这个操作' : text;
  } catch (_) {
    return '浏览器拒绝了这个操作';
  }
}
