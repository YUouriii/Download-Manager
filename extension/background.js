// DM browser extension background script.
// Watches for browser downloads; when one starts, hands its URL to the local
// DM app (http://127.0.0.1:8910/enqueue) and cancels the browser download.
// If DM is not running, the browser download continues untouched.

const DEFAULT_APP = 'http://127.0.0.1:8910';

function getConfig() {
  return new Promise((resolve) => {
    chrome.storage.local.get({ dmEnabled: true, dmAppUrl: DEFAULT_APP }, (cfg) => resolve(cfg));
  });
}

function cleanFileName(name) {
  let s = String(name || '').split(/[\\/]/).pop();
  s = s.replace(/[\u0000-\u001f<>:"/\\|?*]+/g, ' ').replace(/\s+/g, ' ').trim();
  s = s.replace(/^[. ]+|[. ]+$/g, '');
  if (!s) return '';
  if (s.length > 120) {
    const dot = s.lastIndexOf('.');
    const ext = dot > 0 && s.length - dot <= 16 ? s.slice(dot) : '';
    s = s.slice(0, 120 - ext.length) + ext;
  }
  return s;
}

async function baseUrl() {
  const cfg = await getConfig();
  return String(cfg.dmAppUrl || DEFAULT_APP).replace(/\/+$/, '');
}

async function sendHello() {
  try {
    const base = await baseUrl();
    await fetch(base + '/hello', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: chrome.runtime.getManifest().version,
        id: chrome.runtime.id,
      }),
    });
  } catch (e) {
    // DM not running
  }
}

async function sendToApp(appUrl, payload) {
  try {
    const base = String(appUrl || DEFAULT_APP).replace(/\/+$/, '');
    const res = await fetch(base + '/enqueue', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) return false;
    const data = await res.json();
    return !!(data && data.ok && (data.added || 0) > 0);
  } catch (e) {
    return false;
  }
}

function showBadge(text, color) {
  if (!chrome.action || !chrome.action.setBadgeText) return;
  try {
    chrome.action.setBadgeBackgroundColor({ color });
    chrome.action.setBadgeText({ text });
    setTimeout(() => {
      try { chrome.action.setBadgeText({ text: '' }); } catch (e) {}
    }, 2500);
  } catch (e) {}
}

const handled = new Set();

chrome.downloads.onCreated.addListener(async (item) => {
  if (!item || handled.has(item.id)) return;

  const cfg = await getConfig();
  if (!cfg.dmEnabled) return;

  const url = item.finalUrl || item.url || '';
  // blob:, data:, filesystem: etc. cannot be fetched by DM; let the browser handle them
  if (!/^https?:\/\//i.test(url)) return;

  const filename = cleanFileName(item.filename);
  const payload = filename ? { url, filename } : { url };

  const ok = await sendToApp(cfg.dmAppUrl, payload);
  if (!ok) return; // DM is not running: keep the browser's own download

  handled.add(item.id);
  try { await chrome.downloads.cancel(item.id); } catch (e) {}
  try { await chrome.downloads.erase({ id: item.id }); } catch (e) {}
  showBadge('OK', '#2ea043');
  sendHello();
  setTimeout(() => handled.delete(item.id), 60000);
});

chrome.runtime.onInstalled.addListener(() => { sendHello(); });
chrome.runtime.onStartup.addListener(() => { sendHello(); });
sendHello();
