const tauriApi = window.__TAURI__ && window.__TAURI__.core;
const invoke = tauriApi ? tauriApi.invoke : async () => {
  throw new Error('Tauri API not available (run inside the app)');
};

// ---------- constants / state ----------
const LS_ITEMS = 'dm.items.v1';
const LS_SETTINGS = 'dm.settings.v1';
const BRIDGE_URL = 'http://127.0.0.1:8910';
const DEFAULT_SETTINGS = {
  maxTransfers: 1,
  defaultSegCount: 8,
  speedLimit: 0,
  folder: '',
  autoStart: true,
  checkUpdates: true,
  autoUpdate: false,
};

let settings = loadSettings();
let items = [];
let tasks = new Map(); // taskId -> {itemId, segIndex, filePath, end, base}
let activeCount = 0;
let defaultFolder = '';
// queue auto-continues by default

// ---------- settings ----------
function loadSettings() {
  let raw = null;
  try {
    raw = JSON.parse(localStorage.getItem(LS_SETTINGS));
  } catch (e) {
    raw = null;
  }
  const s = Object.assign({}, DEFAULT_SETTINGS, raw || {});
  s.maxTransfers = clampInt(s.maxTransfers, 1, 64, 1);
  s.defaultSegCount = clampInt(s.defaultSegCount, 1, 32, DEFAULT_SETTINGS.defaultSegCount);
  s.speedLimit = Math.max(0, Number(s.speedLimit) || 0);
  s.folder = typeof s.folder === 'string' ? s.folder : '';
  s.autoStart = s.autoStart !== false;
  return s;
}

function saveSettings() {
  try {
    localStorage.setItem(LS_SETTINGS, JSON.stringify(settings));
  } catch (e) {}
}

function clampInt(v, lo, hi, fallback) {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(hi, Math.max(lo, n));
}

function effectiveDefaultFolder() {
  return settings.folder || defaultFolder;
}

function refreshFolderPlaceholder() {
  const inp = document.getElementById('folder-input');
  if (inp) {
    inp.placeholder = 'Default: ' + (defaultFolder || 'Downloads');
    if (!inp.dataset.useredited) inp.value = settings.folder || '';
  }
}

// ---------- small helpers ----------
const MAX_NAME_LEN = 120;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

// Make a string safe + short enough to be a Windows file name.
function sanitizeFileName(name) {
  let s = String(name || '').split(/[\\/]/).pop();
  s = s.replace(/[\u0000-\u001f<>:"/\\|?*]+/g, ' ').replace(/\s+/g, ' ').trim();
  s = s.replace(/^[. ]+|[. ]+$/g, '');
  if (!s) return 'download';
  if (WINDOWS_RESERVED.test(s)) s = '_' + s;
  if (s.length > MAX_NAME_LEN) {
    const dot = s.lastIndexOf('.');
    const ext = dot > 0 && s.length - dot <= 16 ? s.slice(dot) : '';
    s = s.slice(0, MAX_NAME_LEN - ext.length).trimEnd() + ext;
  }
  return s || 'download';
}

function guessFileName(url) {
  try {
    const u = new URL(url);
    let name = u.pathname.split('/').pop() || 'download';
    try { name = decodeURIComponent(name); } catch (e) {}
    if (!name || name === '/' || name.length > 80) return 'download';
    return sanitizeFileName(name);
  } catch (e) {
    return 'download';
  }
}

function makeSegments(total, count) {
  const segs = [];
  for (let i = 0; i < count; i++) {
    const start = Math.floor((total * i) / count);
    const end = i === count - 1 ? total : Math.floor((total * (i + 1)) / count);
    if (end > start) segs.push({ start, end, received: 0, done: false });
  }
  return segs;
}

function joinPath(folder, fileName) {
  return folder ? folder.replace(/[\\/]+$/, '') + '\\' + fileName : fileName;
}

async function getFileSize(path) {
  if (!path) return 0;
  try {
    const s = await invoke('dm_file_size', { path });
    return s || 0;
  } catch (e) {
    return 0;
  }
}

function makeItem(url, folder) {
  return {
    id: crypto.randomUUID(),
    url,
    fileName: guessFileName(url),
    autoName: true,
    folder,
    total: null,
    rangeOk: false,
    segCount: settings.defaultSegCount,
    state: 'queued',
    paused: false,
    segments: [],
    error: null,
    scheduledAt: null,
    createdAt: Date.now(),
    _lastReceived: 0,
    _lastTime: 0,
    speed: 0,
    waitForQueue: false,
  };
}

// ---------- persistence ----------
function persistItem(it) {
  return {
    id: it.id,
    url: it.url,
    fileName: it.fileName,
    autoName: it.autoName !== false,
    folder: it.folder,
    total: it.total,
    rangeOk: it.rangeOk,
    segCount: it.segCount,
    state: it.state,
    scheduledAt: it.scheduledAt || null,
    waitForQueue: !!it.waitForQueue,
    segments: it.segments.map((s) => ({ start: s.start, end: s.end, received: s.received || 0, done: s.done })),
    error: it.error,
    createdAt: it.createdAt,
  };
}

function saveItems() {
  try {
    localStorage.setItem(LS_ITEMS, JSON.stringify(items.map(persistItem)));
  } catch (e) {}
}

function loadRawItems() {
  try {
    return JSON.parse(localStorage.getItem(LS_ITEMS)) || [];
  } catch (e) {
    return [];
  }
}

// ---------- probing ----------
async function probeItem(item, opts) {
  const noStart = !!(opts && opts.noStart);
  try {
    const res = await invoke('dm_probe', { url: item.url });
    item.total = res.size;
    item.rangeOk = !!res.range_ok;
    if (res.filename && item.autoName !== false) {
      const clean = sanitizeFileName(res.filename);
      if (clean) {
        item.fileName = clean;
        item.autoName = false;
      }
    }
    if (item.total && item.total > 0) {
      if (!item.segments.length) {
        const n = item.rangeOk ? item.segCount : 1;
        item.segments = makeSegments(item.total, n);
      }
      item.error = null;
      if (item.scheduledAt && item.scheduledAt > Date.now()) {
        item.state = 'scheduled';
      } else if (item.scheduledAt) {
        item.scheduledAt = null;
        if (!noStart && settings.autoStart) {
          item.state = 'running';
          pump();
        }
      } else if (!noStart && item.state === 'queued' && settings.autoStart) {
        item.state = 'running';
        pump();
      }
    } else {
      item.state = 'error';
      item.error = 'Could not determine file size (is the URL reachable?)';
    }
  } catch (e) {
    item.state = 'error';
    item.error = String((e && e.message) || e);
  }
}

// ---------- adding ----------
async function addUrls(text) {
  const urls = text.split(/\r?\n|,/).map((s) => s.trim()).filter(Boolean);
  if (!urls.length) return;
  const folderInput = document.getElementById('folder-input');
  const typed = folderInput && folderInput.value.trim();
  if (typed) {
    settings.folder = typed;
    saveSettings();
    if (folderInput) folderInput.dataset.useredited = '';
  }
  const folder = typed || effectiveDefaultFolder();
  const schedInput = document.getElementById('schedule-input');
  let schedTs = 0;
  if (schedInput && schedInput.value) {
    const ts = new Date(schedInput.value).getTime();
    if (Number.isFinite(ts) && ts > Date.now()) schedTs = ts;
  }
  for (const url of urls) {
    const item = makeItem(url, folder);
    if (schedTs) {
      item.scheduledAt = schedTs;
      item.state = 'scheduled';
    }
    items.push(item);
    render();
    await probeItem(item);
    saveItems();
    render();
  }
  if (schedInput && schedTs) schedInput.value = '';
  if (schedTs) flashStatus('Scheduled ' + (urls.length > 1 ? urls.length + ' downloads' : 'download') + ' for ' + formatWhen(schedTs));
  pump();
}

// ---------- task management ----------
function segIsBusy(itemId, segIndex) {
  for (const t of tasks.values()) {
    if (t.itemId === itemId && t.segIndex === segIndex) return true;
  }
  return false;
}

function itemHasActiveTask(itemId) {
  for (const t of tasks.values()) {
    if (t.itemId === itemId) return true;
  }
  return false;
}

function activeItemIds() {
  const ids = new Set();
  for (const t of tasks.values()) ids.add(t.itemId);
  return ids;
}

let pumping = false;
// "Max simultaneous transfers" limits how many downloads run at once; every
// running download is free to use all of its segments in parallel, which is
// what actually saturates the connection.
async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    const limit = Math.max(1, settings.maxTransfers || 1);
    const activeItems = activeItemIds();
    for (const item of items) {
      if (item.state !== 'running') continue;
      if (!item.total || !item.segments.length) continue;
      const isActive = activeItems.has(item.id);
      if (!isActive && activeItems.size >= limit) continue;
      const filePath = joinPath(item.folder, item.fileName);
      for (let i = 0; i < item.segments.length; i++) {
        const seg = item.segments[i];
        if (seg.done) continue;
        const have = Math.max(0, seg.received || 0);
        const start = seg.start + have;
        if (start >= seg.end) {
          seg.done = true;
          continue;
        }
        if (segIsBusy(item.id, i)) continue;
        try {
          const taskId = await invoke('dm_start_task', {
            url: item.url,
            start,
            end: seg.end,
            file_path: filePath,
            speed_limit: Math.floor(settings.speedLimit * 1024 * 1024),
          });
          if (item.state !== 'running') {
            // paused or removed while the task was being created
            invoke('dm_cancel_task', { task_id: taskId });
            break;
          }
          tasks.set(taskId, { itemId: item.id, segIndex: i, filePath, end: seg.end, base: have });
          activeItems.add(item.id);
          activeCount = tasks.size;
        } catch (e) {
          console.error(e);
        }
      }
    }
  } finally {
    pumping = false;
  }
}

function checkDone(item) {
  if (!item || !item.total) return;
  for (const seg of item.segments) {
    if (!seg.done) return;
  }
  item.state = 'done';
  item.speed = 0;
}

function itemReceived(item) {
  let sum = 0;
  for (const seg of item.segments) sum += seg.received || 0;
  return sum;
}

function refreshSegments() {
  const now = Date.now();
  for (const item of items) {
    if (!item.total) continue;
    const received = itemReceived(item);
    const dt = (now - (item._lastTime || now)) / 1000;
    if (dt > 0 && item.state === 'running') {
      item.speed = Math.max(0, (received - (item._lastReceived || 0)) / dt);
    } else {
      item.speed = 0;
    }
    item._lastReceived = received;
    item._lastTime = now;
    checkDone(item);
  }
}

function cancelItemTasks(item) {
  for (const [taskId, task] of Array.from(tasks)) {
    if (task.itemId === item.id) {
      invoke('dm_cancel_task', { task_id: taskId });
      tasks.delete(taskId);
    }
  }
  activeCount = tasks.size;
}

async function setPaused(item, paused) {
  item.paused = paused;
  if (paused) {
    cancelItemTasks(item);
    item.state = 'paused';
    item.speed = 0;
  } else if (item.state === 'paused') {
    item.state = 'running';
  }
  saveItems();
  pump();
  render();
}

// startQueue removed: queue auto-continues

// ---------- polling ----------
let lastSaveAt = 0;
function startPolling() {
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const hadTasks = tasks.size > 0;
      if (hadTasks) {
        const byId = new Map(items.map((i) => [i.id, i]));
        for (const [taskId, task] of Array.from(tasks)) {
          let prog = null;
          try {
            prog = await invoke('dm_task_progress', { task_id: taskId });
          } catch (e) {
            prog = null;
          }
          const item = byId.get(task.itemId);
          const seg = item && item.segments[task.segIndex];
          if (!prog) {
            tasks.delete(taskId);
            continue;
          }
          const got = prog.received || 0;
          if (seg) {
            seg.received = Math.min(seg.end - seg.start, task.base + got);
            if (seg.received >= seg.end - seg.start) {
              seg.done = true;
              tasks.delete(taskId);
              continue;
            }
          }
          if (prog.done) {
            tasks.delete(taskId);
            if (prog.error && item) {
              item.state = 'error';
              item.error = prog.error;
              item.speed = 0;
            } else if (item && got === 0) {
              item.state = 'error';
              item.error = 'Server returned no data';
              item.speed = 0;
            }
          }
        }
        activeCount = tasks.size;
        refreshSegments();
      }
      // auto-continue queue: waiting items become running; pump only gives
      // them real tasks when a transfer slot is free
      let promoted = false;
      for (const item of items) {
        if (item.state === 'queued' && item.total && !item.paused && !item.scheduledAt) {
          item.state = 'running';
          if (item.waitForQueue) item.waitForQueue = false;
          promoted = true;
        }
      }
      if (hadTasks || promoted || tasks.size > 0) {
        await pump();
        // Persist progress at most every 1.5s while downloading (and right
        // away when the last task finishes) to avoid hammering localStorage.
        const now = Date.now();
        if (tasks.size === 0 || now - lastSaveAt >= 1500) {
          saveItems();
          lastSaveAt = now;
        }
        render();
      }
    } finally {
      busy = false;
    }
  }, 500);
}

// ---------- browser extension bridge ----------
async function addRemote(url, filename) {
  // safety net: ignore duplicate hand-offs (e.g. two copies of the extension)
  const now = Date.now();
  const dup = items.some((i) => i.url === url && (i.state === 'running' || i.state === 'queued' || now - (i.createdAt || 0) < 15000));
  if (dup) return;
  const folderInput = document.getElementById('folder-input');
  const typed = folderInput && folderInput.value.trim();
  if (typed) {
    settings.folder = typed;
    saveSettings();
    if (folderInput) folderInput.dataset.useredited = '';
  }
  const folder = typed || effectiveDefaultFolder();
  const item = makeItem(url, folder);
  const name = filename ? sanitizeFileName(filename) : '';
  // trust the browser's name only when it looks like a real file name; a long
  // token without an extension is usually just the URL path, so let the probe's
  // Content-Disposition name win instead
  const looksReal = name && name !== 'download' && (/\.[A-Za-z0-9]{1,8}$/.test(name) || name.length <= 60);
  if (looksReal) {
    item.fileName = name;
    item.autoName = false;
  }
  items.push(item);
  render();
  await probeItem(item);
  if (item.state === 'queued' && item.total) {
    item.state = 'running';
  }
  saveItems();
  pump();
  flashStatus('Caught from browser: ' + item.fileName);
  render();
}

function startBridgePolling() {
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const res = await fetch(BRIDGE_URL + '/pending', { cache: 'no-store' });
      if (res.ok) {
        const list = await res.json();
        if (Array.isArray(list) && list.length) {
          for (const p of list) {
            if (p && typeof p.url === 'string') await addRemote(p.url, p.filename);
          }
        }
      }
    } catch (e) {
      // bridge not reachable: ignore
    } finally {
      busy = false;
    }
  }, 1000);
}

function startHealthPolling() {
  const btn = document.getElementById('ext-btn');
  if (!btn) return;
  const check = async () => {
    try {
      const res = await fetch(BRIDGE_URL + '/health', { cache: 'no-store' });
      if (!res.ok) return;
      const h = await res.json();
      const connected = !!(h.extension && typeof h.extension.seenAgoMs === 'number' && h.extension.seenAgoMs < 5 * 60 * 1000);
      const want = connected ? 'none' : '';
      if (btn.style.display !== want) btn.style.display = want;
    } catch (e) {
      // ignore
    }
  };
  check();
  setInterval(check, 3000);
}

// ---------- updates ----------
let updateInfo = null;
let updateDownloadedPath = null;
let updateChecking = false;
let updateDownloading = false;

function setUpdateStatus(text) {
  const el = document.getElementById('update-status');
  if (el) el.textContent = text || '';
}

function hideUpdateBanner() {
  const b = document.getElementById('update-banner');
  if (b) b.classList.add('hidden');
}

function showUpdateBanner(info) {
  const b = document.getElementById('update-banner');
  if (!b) return;
  const title = document.getElementById('update-title');
  const desc = document.getElementById('update-desc');
  const btn = document.getElementById('update-action');
  if (title) title.textContent = 'Update available: v' + (info.latest || '?');
  if (desc) {
    desc.textContent = info.asset_url
      ? 'You have v' + (info.current || '?') + '. Download and install the new installer.'
      : 'You have v' + (info.current || '?') + '. Open the release page to download it.';
  }
  if (btn) {
    btn.disabled = false;
    btn.textContent = info.asset_url ? 'Download & install' : 'Open release page';
  }
  b.classList.remove('hidden');
}

async function checkForUpdates(manual) {
  if (updateChecking) return;
  updateChecking = true;
  if (manual) setUpdateStatus('Checking for updates...');
  try {
    const info = await invoke('dm_check_update');
    updateInfo = info;
    if (!info || !info.available) {
      updateDownloadedPath = null;
      setUpdateStatus('You are up to date (v' + (info ? info.current : '?') + ').');
      hideUpdateBanner();
      if (manual) flashStatus('You are up to date (v' + (info ? info.current : '?') + ')');
      return;
    }
    setUpdateStatus('Version ' + info.latest + ' is available (you have ' + info.current + ').');
    showUpdateBanner(info);
    if (manual) flashStatus('Update ' + info.latest + ' available');
    if (settings.autoUpdate && info.asset_url && !updateDownloadedPath) {
      downloadUpdate().catch(() => {});
    }
  } catch (e) {
    setUpdateStatus('Update check failed: ' + String((e && e.message) || e));
    if (manual) flashStatus('Update check failed');
  } finally {
    updateChecking = false;
  }
}

async function downloadUpdate() {
  if (!updateInfo || !updateInfo.asset_url) {
    if (updateInfo && updateInfo.url) {
      try { await invoke('dm_open_install'); } catch (e) {}
    }
    return null;
  }
  if (updateDownloadedPath) return updateDownloadedPath;
  if (updateDownloading) return null;
  updateDownloading = true;
  const btn = document.getElementById('update-action');
  const desc = document.getElementById('update-desc');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Downloading...';
  }
  if (desc) desc.textContent = 'Downloading ' + (updateInfo.asset_name || 'installer') + '...';
  setUpdateStatus('Downloading update ' + (updateInfo.latest || '') + '...');
  try {
    updateDownloadedPath = await invoke('dm_download_update', {
      url: updateInfo.asset_url,
      name: updateInfo.asset_name || null,
    });
    setUpdateStatus('Update ' + updateInfo.latest + ' downloaded and ready to install.');
    if (desc) desc.textContent = 'Downloaded. Click install to restart into v' + updateInfo.latest + '.';
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Install & restart';
    }
    flashStatus('Update downloaded');
    render();
    return updateDownloadedPath;
  } catch (e) {
    updateDownloading = false;
    updateDownloadedPath = null;
    if (desc) desc.textContent = 'Download failed: ' + String((e && e.message) || e);
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Download & install';
    }
    setUpdateStatus('Update download failed: ' + String((e && e.message) || e));
    flashStatus('Update download failed');
    return null;
  } finally {
    updateDownloading = false;
  }
}

async function installUpdate() {
  if (!updateInfo) return;
  if (!updateInfo.asset_url) {
    if (updateInfo.url) window.open(updateInfo.url, '_blank');
    return;
  }
  let path = updateDownloadedPath;
  if (!path) path = await downloadUpdate();
  if (!path) return;
  const btn = document.getElementById('update-action');
  const desc = document.getElementById('update-desc');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Installing...';
  }
  if (desc) desc.textContent = 'Launching the installer. DM will close now.';
  try {
    await invoke('dm_install_update', { path });
  } catch (e) {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Install & restart';
    }
    if (desc) desc.textContent = 'Install failed: ' + String((e && e.message) || e);
    flashStatus('Could not launch installer');
  }
}

// ---------- formatting ----------
function formatSpeed(bytesPerSec) {
  if (!bytesPerSec || bytesPerSec <= 0) return '0 B/s';
  if (bytesPerSec >= 1024 * 1024 * 1024) return (bytesPerSec / (1024 * 1024 * 1024)).toFixed(2) + ' GB/s';
  if (bytesPerSec >= 1024 * 1024) return (bytesPerSec / (1024 * 1024)).toFixed(2) + ' MB/s';
  if (bytesPerSec >= 1024) return Math.round(bytesPerSec / 1024) + ' KB/s';
  return Math.round(bytesPerSec) + ' B/s';
}

function formatBytes(n) {
  if (!n || n <= 0) return '0 B';
  if (n >= 1073741824) return (n / 1073741824).toFixed(2) + ' GB';
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
  if (n >= 1024) return Math.round(n / 1024) + ' KB';
  return Math.round(n) + ' B';
}

function formatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '';
  seconds = Math.ceil(seconds);
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (h > 0) return h + 'h ' + String(m).padStart(2, '0') + 'm';
  if (m > 0) return m + 'm ' + String(s).padStart(2, '0') + 's';
  return s + 's';
}

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const STATE_LABELS = {
  queued: 'Queued',
  scheduled: 'Scheduled',
  running: 'Downloading',
  paused: 'Paused',
  done: 'Done',
  error: 'Error',
};

// list filter (the "Show" dropdown above the queue)
let currentFilter = 'all';
const FILTER_EMPTY_LABELS = {
  running: 'downloading',
  queued: 'queued',
  paused: 'paused',
  scheduled: 'scheduled',
  done: 'completed',
  error: 'failed',
};

function formatWhen(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const time = pad(d.getHours()) + ':' + pad(d.getMinutes());
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  if (sameDay) return 'today at ' + time;
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  if (d.getFullYear() === tomorrow.getFullYear() && d.getMonth() === tomorrow.getMonth() && d.getDate() === tomorrow.getDate()) {
    return 'tomorrow at ' + time;
  }
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ' at ' + time;
}

function toLocalInput(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}

// ---------- scheduling ----------
let scheduleItemId = null;

function openScheduleModal(item) {
  scheduleItemId = item.id;
  const inp = document.getElementById('schedule-time');
  if (inp) {
    if (item.scheduledAt) inp.value = toLocalInput(item.scheduledAt);
    else {
      const d = new Date(Date.now() + 60 * 60 * 1000);
      d.setSeconds(0, 0);
      inp.value = toLocalInput(d.getTime());
    }
  }
  const m = document.getElementById('schedule-modal');
  if (m) {
    m.classList.remove('hidden');
    m.setAttribute('aria-hidden', 'false');
  }
}

function closeScheduleModal() {
  const m = document.getElementById('schedule-modal');
  if (m) {
    m.classList.add('hidden');
    m.setAttribute('aria-hidden', 'true');
  }
  scheduleItemId = null;
}

function applySchedule(ts) {
  const item = items.find((i) => i.id === scheduleItemId);
  if (!item) return;
  item.scheduledAt = ts;
  if (ts && ts > Date.now()) {
    if (item.state !== 'done') item.state = 'scheduled';
  } else if (item.state === 'scheduled') {
    item.state = item.total ? 'running' : 'queued';
  }
  saveItems();
  pump();
  render();
  if (ts && ts > Date.now()) flashStatus('Scheduled for ' + formatWhen(ts));
  else flashStatus('Schedule cleared');
}

function saveScheduleFromModal() {
  const inp = document.getElementById('schedule-time');
  const v = inp ? inp.value : '';
  if (!v) {
    applySchedule(null);
    closeScheduleModal();
    return;
  }
  const ts = new Date(v).getTime();
  if (!Number.isFinite(ts)) {
    flashStatus('Pick a valid date and time');
    return;
  }
  applySchedule(ts);
  closeScheduleModal();
}

function clearScheduleFromModal() {
  applySchedule(null);
  closeScheduleModal();
}

function startScheduler() {
  setInterval(() => {
    const now = Date.now();
    let changed = false;
    for (const item of items) {
      if (item.state === 'scheduled' && item.scheduledAt && item.scheduledAt <= now) {
        item.scheduledAt = null;
        item.state = item.total ? 'running' : 'queued';
        changed = true;
      }
    }
    if (changed) {
      saveItems();
      pump();
      render();
    }
  }, 1000);
}

// ---------- toast ----------
let toastTimer = 0;
function flashStatus(msg) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg || '';
  if (toastTimer) clearTimeout(toastTimer);
  if (msg) {
    el.classList.add('show');
    toastTimer = setTimeout(() => {
      el.classList.remove('show');
      toastTimer = 0;
    }, 3200);
  } else {
    el.classList.remove('show');
  }
}

// ---------- rendering ----------
// Kept keyed by item id so the 500ms progress tick updates numbers in place
// instead of rebuilding the list (which would break hover and cause flicker).
const itemNodes = new Map();

function setText(el, text) {
  if (el && el.textContent !== text) el.textContent = text;
}

function buildItemNode(item) {
  const el = document.createElement('div');
  el.dataset.id = item.id;
  el.innerHTML =
    '<div class="file-ico" aria-hidden="true"><span></span></div>' +
    '<div class="item-main">' +
      '<div class="item-top"><span class="item-name"></span><span class="badge"></span></div>' +
      '<div class="segs"></div>' +
      '<div class="item-meta"></div>' +
    '</div>' +
    '<div class="actions"></div>';
  el.addEventListener('click', (ev) => {
    const b = ev.target && ev.target.closest ? ev.target.closest('button[data-act]') : null;
    if (!b) return;
    handleItemAction(b.dataset.act, el.dataset.id);
  });
  const refs = {
    el,
    ico: el.querySelector('.file-ico span'),
    name: el.querySelector('.item-name'),
    badge: el.querySelector('.badge'),
    segs: el.querySelector('.segs'),
    meta: el.querySelector('.item-meta'),
    actions: el.querySelector('.actions'),
    segEls: [],
    segCount: -1,
    actionsKey: '',
    metaHtml: '',
  };
  itemNodes.set(item.id, refs);
  return refs;
}

async function handleItemAction(act, id) {
  const item = items.find((i) => i.id === id);
  if (!item) return;
  if (act === 'start') {
    item.scheduledAt = null;
    item.state = 'running';
    pump();
  } else if (act === 'startnow') {
    item.scheduledAt = null;
    item.state = item.total ? 'running' : 'queued';
    saveItems();
    pump();
  } else if (act === 'schedule') {
    openScheduleModal(item);
    return;
  } else if (act === 'pause') {
    setPaused(item, true);
  } else if (act === 'resume') {
    setPaused(item, false);
  } else if (act === 'retry') {
    item.error = null;
    if (itemReceived(item) === 0) {
      // nothing downloaded yet: probe again for the real file name and size
      item.total = null;
      item.segments = [];
      item.autoName = true;
      item.state = 'queued';
      await probeItem(item);
    } else if (!item.segments.length) {
      item.state = 'queued';
      await probeItem(item);
    } else {
      item.state = 'running';
      pump();
    }
    saveItems();
  } else if (act === 'cancel') {
    cancelItemTasks(item);
    items = items.filter((i) => i.id !== id);
    saveItems();
  }
  render();
}

function render() {
  const list = document.getElementById('list');
  if (!list) return;
  let totalSpeed = 0;
  let queuedCount = 0;
  let scheduledCount = 0;
  let activeItems = 0;
  const seen = new Set();
  const allIds = new Set();
  const nodes = [];

  for (const item of items) {
    const total = item.total || 0;
    const received = itemReceived(item);
    const percent = total > 0 ? Math.min(100, (received / total) * 100) : 0;
    const rawState = STATE_LABELS[item.state] ? item.state : 'queued';
    // a download that is not the one actually transferring is waiting in the
    // queue, not downloading
    const waiting = rawState === 'running' && !itemHasActiveTask(item.id);
    const state = waiting ? 'queued' : rawState;
    if (state === 'queued') queuedCount++;
    if (state === 'scheduled') scheduledCount++;
    if (rawState === 'running' && !waiting) {
      activeItems += 1;
      totalSpeed += item.speed || 0;
    }
    allIds.add(item.id);
    // header counters always cover every download; only the list is filtered
    if (currentFilter !== 'all' && state !== currentFilter) continue;

    const extMatch = /\.([A-Za-z0-9]{1,5})$/.exec(item.fileName || '');
    const ext = extMatch ? extMatch[1].toUpperCase().slice(0, 4) : 'FILE';

    let refs = itemNodes.get(item.id);
    if (!refs) refs = buildItemNode(item);
    seen.add(item.id);

    const rowClass = 'item ' + state + (waiting ? ' waiting' : '');
    if (refs.el.className !== rowClass) refs.el.className = rowClass;
    setText(refs.ico, ext);
    if (refs.name.textContent !== item.fileName) {
      refs.name.textContent = item.fileName;
      refs.name.title = item.fileName;
    }
    const badgeClass = 'badge ' + state;
    if (refs.badge.className !== badgeClass) refs.badge.className = badgeClass;
    setText(refs.badge, STATE_LABELS[state]);

    // progress bars
    const widths = [];
    const titles = [];
    if (item.segments.length) {
      for (const seg of item.segments) {
        const len = seg.end - seg.start;
        const got = seg.done ? len : Math.min(seg.received || 0, len);
        const pct = len > 0 ? (got / len) * 100 : 0;
        widths.push(pct.toFixed(1) + '%');
        titles.push(Math.round(pct) + '%');
      }
    } else {
      widths.push(percent.toFixed(1) + '%');
      titles.push(Math.round(percent) + '%');
    }
    if (refs.segCount !== widths.length || refs.segs.children.length !== widths.length) {
      refs.segs.textContent = '';
      refs.segEls = [];
      for (let i = 0; i < widths.length; i++) {
        const wrap = document.createElement('span');
        wrap.className = 'seg';
        const bar = document.createElement('i');
        wrap.appendChild(bar);
        refs.segs.appendChild(wrap);
        refs.segEls.push({ wrap, bar });
      }
      refs.segCount = widths.length;
    }
    for (let i = 0; i < widths.length; i++) {
      const s = refs.segEls[i];
      if (s.bar.style.width !== widths[i]) s.bar.style.width = widths[i];
      if (s.wrap.title !== titles[i]) s.wrap.title = titles[i];
    }

    // action buttons (rebuilt only when the set changes)
    const actions = [];
    if (state === 'scheduled') {
      actions.push(['startnow', 'Start now', false]);
      actions.push(['schedule', 'Change time', false]);
    } else if (waiting) {
      actions.push(['pause', 'Pause', false]);
    } else if (state === 'queued') {
      actions.push(['start', 'Start', false]);
      actions.push(['schedule', 'Schedule', false]);
    } else if (state === 'running') {
      actions.push(['pause', 'Pause', false]);
    } else if (state === 'paused') {
      actions.push(['resume', 'Resume', false]);
      actions.push(['schedule', 'Schedule', false]);
    } else if (state === 'error') {
      actions.push(['retry', 'Retry', false]);
      actions.push(['schedule', 'Schedule', false]);
    }
    actions.push(['cancel', 'Remove', true]);
    const actionsKey = actions.map((a) => a[0]).join(',');
    if (refs.actionsKey !== actionsKey) {
      refs.actions.textContent = '';
      for (const [act, label, danger] of actions) {
        const b = document.createElement('button');
        b.type = 'button';
        b.dataset.act = act;
        if (danger) b.className = 'danger';
        b.textContent = label;
        refs.actions.appendChild(b);
      }
      refs.actionsKey = actionsKey;
    }

    // meta line (html rebuilt only when its text changes)
    const meta = [];
    meta.push('<span class="strong">' + Math.round(percent) + '%</span>');
    if (total > 0) meta.push('<span>' + formatBytes(received) + ' / ' + formatBytes(total) + '</span>');
    if (state === 'running') {
      meta.push('<span>' + formatSpeed(item.speed || 0) + '</span>');
      if ((item.speed || 0) > 0 && received < total) {
        meta.push('<span>ETA ' + formatEta((total - received) / item.speed) + '</span>');
      }
    }
    if (item.segments.length > 1) meta.push('<span>' + item.segments.length + ' segments</span>');
    if (waiting) meta.push('<span class="waiting-note">Waiting for a free transfer slot</span>');
    else if (state === 'queued' && !settings.autoStart) meta.push('<span>press Start to begin</span>');
    if (state === 'scheduled' && item.scheduledAt) {
      meta.push('<span class="when">Starts ' + escapeHtml(formatWhen(item.scheduledAt)) + '</span>');
    }
    if (state === 'error' && item.error) meta.push('<span class="err">' + escapeHtml(item.error) + '</span>');
    const metaHtml = meta.join('');
    if (refs.metaHtml !== metaHtml) {
      refs.metaHtml = metaHtml;
      refs.meta.innerHTML = metaHtml;
    }

    nodes.push(refs.el);
  }

  // keep DOM order in sync without touching nodes that are already in place
  for (let i = 0; i < nodes.length; i++) {
    const current = list.children[i];
    if (current !== nodes[i]) list.insertBefore(nodes[i], current || null);
  }
  while (list.children.length > nodes.length) list.removeChild(list.lastElementChild);
  for (const id of Array.from(itemNodes.keys())) {
    if (!allIds.has(id)) itemNodes.delete(id);
  }

  const empty = document.getElementById('empty');
  if (empty) {
    const display = items.length ? 'none' : '';
    if (empty.style.display !== display) empty.style.display = display;
  }

  // shown when there are downloads but none match the active filter
  const filterEmpty = document.getElementById('filter-empty');
  if (filterEmpty) {
    const show = items.length > 0 && nodes.length === 0;
    if (show === filterEmpty.classList.contains('hidden')) {
      filterEmpty.classList.toggle('hidden', !show);
    }
    if (show) {
      setText(
        document.getElementById('filter-empty-text'),
        'No ' + (FILTER_EMPTY_LABELS[currentFilter] || currentFilter) + ' downloads right now.'
      );
    }
  }

  setText(document.getElementById('stat-active'), String(activeItems));
  setText(document.getElementById('stat-queued'), String(queuedCount));
  setText(document.getElementById('stat-scheduled'), String(scheduledCount));
  setText(document.getElementById('stat-speed'), formatSpeed(totalSpeed));
}

// ---------- folder picker ----------
async function pickFolderInto(inputId) {
  try {
    const folder = await invoke('dm_pick_folder');
    if (folder) {
      const inp = document.getElementById(inputId);
      if (inp) inp.value = folder;
    }
  } catch (e) {
    flashStatus('Folder picker not available: ' + String((e && e.message) || e));
  }
}

// ---------- settings modal ----------
function openSettings() {
  document.getElementById('set-maxtrans').value = settings.maxTransfers;
  document.getElementById('set-seg').value = settings.defaultSegCount;
  document.getElementById('set-speed').value = settings.speedLimit;
  document.getElementById('set-folder').value = settings.folder || '';
  document.getElementById('set-autostart').checked = !!settings.autoStart;
  const chk = document.getElementById('set-check-updates');
  if (chk) chk.checked = settings.checkUpdates !== false;
  const aut = document.getElementById('set-auto-update');
  if (aut) aut.checked = !!settings.autoUpdate;
  if (updateInfo && updateInfo.available) {
    setUpdateStatus('Version ' + updateInfo.latest + ' is available (you have ' + updateInfo.current + ').');
  }
  const m = document.getElementById('settings-modal');
  m.classList.remove('hidden');
  m.setAttribute('aria-hidden', 'false');
}

function closeSettings() {
  const m = document.getElementById('settings-modal');
  m.classList.add('hidden');
  m.setAttribute('aria-hidden', 'true');
}

function saveSettingsFromForm() {
  settings.maxTransfers = clampInt(document.getElementById('set-maxtrans').value, 1, 64, 1);
  settings.defaultSegCount = clampInt(document.getElementById('set-seg').value, 1, 32, 6);
  settings.speedLimit = Math.max(0, Number(document.getElementById('set-speed').value) || 0);
  settings.folder = document.getElementById('set-folder').value.trim();
  settings.autoStart = document.getElementById('set-autostart').checked;
  const chk = document.getElementById('set-check-updates');
  if (chk) settings.checkUpdates = chk.checked;
  const aut = document.getElementById('set-auto-update');
  if (aut) settings.autoUpdate = aut.checked;
  saveSettings();
  refreshFolderPlaceholder();
  const fi = document.getElementById('folder-input');
  if (fi) fi.value = settings.folder || '';
  closeSettings();
  flashStatus('Settings saved');
  pump();
  render();
}

function resetSettingsForm() {
  document.getElementById('set-maxtrans').value = DEFAULT_SETTINGS.maxTransfers;
  document.getElementById('set-seg').value = DEFAULT_SETTINGS.defaultSegCount;
  document.getElementById('set-speed').value = DEFAULT_SETTINGS.speedLimit;
  document.getElementById('set-folder').value = '';
  document.getElementById('set-autostart').checked = DEFAULT_SETTINGS.autoStart;
  const chk = document.getElementById('set-check-updates');
  if (chk) chk.checked = DEFAULT_SETTINGS.checkUpdates;
  const aut = document.getElementById('set-auto-update');
  if (aut) aut.checked = DEFAULT_SETTINGS.autoUpdate;
}

// ---------- init ----------
async function init() {
  try {
    defaultFolder = await invoke('default_download_dir');
  } catch (e) {
    defaultFolder = '';
  }
  settings = loadSettings();
  refreshFolderPlaceholder();
  const folderInputEl = document.getElementById('folder-input');
  if (folderInputEl) {
    folderInputEl.addEventListener('input', () => { folderInputEl.dataset.useredited = '1'; });
    folderInputEl.addEventListener('change', () => {
      settings.folder = folderInputEl.value.trim();
      saveSettings();
      folderInputEl.dataset.useredited = '';
      refreshFolderPlaceholder();
    });
    folderInputEl.addEventListener('blur', () => {
      settings.folder = folderInputEl.value.trim();
      saveSettings();
      folderInputEl.dataset.useredited = '';
      refreshFolderPlaceholder();
    });
  }

  // restore items
  items = loadRawItems();
  for (const raw of items) {
    const item = makeItem(raw.url, raw.folder || effectiveDefaultFolder());
    if (raw.id) item.id = raw.id;
    item.autoName = raw.autoName !== false;
    item.fileName = sanitizeFileName(raw.fileName || guessFileName(raw.url));
    item.total = raw.total;
    item.rangeOk = raw.rangeOk;
    item.segCount = raw.segCount || settings.defaultSegCount;
    item.state = raw.state || 'queued';
    item.scheduledAt = raw.scheduledAt || null;
    if (item.state === 'scheduled' && !item.scheduledAt) item.state = 'queued';
    item.waitForQueue = !!raw.waitForQueue;
    item.error = raw.error || null;
    item.segments = raw.segments || [];
    if (item.total && item.total > 0 && !item.segments.length) {
      const n = item.rangeOk ? item.segCount : 1;
      item.segments = makeSegments(item.total, n);
    }
    if (item.total) {
      for (const seg of item.segments) {
        const len = seg.end - seg.start;
        seg.received = Math.min(Math.max(seg.received || 0, 0), len);
        if (seg.done || seg.received >= len) {
          seg.done = true;
          seg.received = len;
        }
      }
    }
  }

  // wire UI
  const urlInput = document.getElementById('url-input');
  const triggerAdd = () => {
    const t = urlInput.value;
    if (t.trim()) {
      addUrls(t);
      urlInput.value = '';
    }
  };
  document.getElementById('add-btn').addEventListener('click', triggerAdd);
  // add-queue removed
  urlInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') triggerAdd();
  });
  document.getElementById('browse-btn').addEventListener('click', () => pickFolderInto('folder-input'));
  document.getElementById('settings-btn').addEventListener('click', openSettings);
  // About moved into Settings
  const extBtn = document.getElementById('ext-btn');
  if (extBtn) {
    extBtn.addEventListener('click', async () => {
      try {
        await invoke('dm_open_install');
      } catch (e) {
        window.open(BRIDGE_URL + '/install', '_blank');
      }
    });
  }
  document.getElementById('settings-close').addEventListener('click', closeSettings);
  document.getElementById('settings-save').addEventListener('click', saveSettingsFromForm);
  document.getElementById('settings-reset').addEventListener('click', resetSettingsForm);
  document.getElementById('set-browse').addEventListener('click', () => pickFolderInto('set-folder'));
  const modal = document.getElementById('settings-modal');
  modal.addEventListener('click', (e) => {
    if (e.target === modal) closeSettings();
  });

  // schedule modal
  const schedModal = document.getElementById('schedule-modal');
  if (schedModal) {
    document.getElementById('schedule-close').addEventListener('click', closeScheduleModal);
    document.getElementById('schedule-save').addEventListener('click', saveScheduleFromModal);
    document.getElementById('schedule-clear').addEventListener('click', clearScheduleFromModal);
    schedModal.addEventListener('click', (e) => {
      if (e.target === schedModal) closeScheduleModal();
    });
  }

  // queue filter dropdown + custom chevron state
  const filterSelect = document.getElementById('filter-select');
  if (filterSelect) {
    const selectWrap = filterSelect.closest('.select-wrap');
    const setOpen = (open) => {
      if (selectWrap) selectWrap.classList.toggle('open', open);
    };
    filterSelect.addEventListener('mousedown', () => setOpen(true));
    filterSelect.addEventListener('touchstart', () => setOpen(true), { passive: true });
    filterSelect.addEventListener('keydown', (e) => {
      if (e.key === ' ' || e.key === 'Enter' || e.key === 'ArrowDown' || e.key === 'ArrowUp') setOpen(true);
      else if (e.key === 'Escape' || e.key === 'Tab') setOpen(false);
    });
    filterSelect.addEventListener('keyup', (e) => {
      if (e.key === 'Escape') setOpen(false);
    });
    filterSelect.addEventListener('change', () => {
      currentFilter = filterSelect.value || 'all';
      setOpen(false);
      render();
    });
    filterSelect.addEventListener('blur', () => setOpen(false));
    const clearFilter = document.getElementById('filter-clear');
    if (clearFilter) {
      clearFilter.addEventListener('click', () => {
        currentFilter = 'all';
        filterSelect.value = 'all';
        setOpen(false);
        render();
      });
    }
  }

  // number steppers in Settings (custom chevron buttons replace native spinners)
  document.querySelectorAll('.num-stepper').forEach((wrap) => {
    const input = wrap.querySelector('input[type="number"]');
    if (!input) return;
    const min = input.min !== '' ? Number(input.min) : -Infinity;
    const max = input.max !== '' ? Number(input.max) : Infinity;
    const step = Number(input.step) || 1;
    const decimals = (String(step).split('.')[1] || '').length;
    wrap.querySelectorAll('.step-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const dir = btn.dataset.step === 'down' ? -1 : 1;
        const cur = Number(input.value) || 0;
        let next = Math.min(max, Math.max(min, cur + dir * step));
        next = Number(next.toFixed(decimals));
        input.value = String(next);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    });
  });

  // updates
  const updateAction = document.getElementById('update-action');
  if (updateAction) updateAction.addEventListener('click', installUpdate);
  const updateLater = document.getElementById('update-later');
  if (updateLater) updateLater.addEventListener('click', hideUpdateBanner);
  const checkUpdatesBtn = document.getElementById('check-updates-btn');
  if (checkUpdatesBtn) checkUpdatesBtn.addEventListener('click', () => checkForUpdates(true));
  try {
    const ver = await invoke('dm_app_version');
    const av = document.getElementById('about-version');
    if (av && ver) av.textContent = 'v' + ver;
  } catch (e) {}

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeSettings();
      closeScheduleModal();
    }
  });

  startPolling();
  startBridgePolling();
  startHealthPolling();
  startScheduler();
  if (settings.checkUpdates !== false) {
    setTimeout(() => checkForUpdates(false), 2000);
  }

  // repair failed items that never downloaded anything (e.g. bad auto-generated name):
  // re-probe so we get the real name from Content-Disposition, but don't auto-start them
  const repaired = new Set();
  for (const item of items) {
    if (item.state === 'error' && itemReceived(item) === 0 && item.autoName !== false) {
      item.total = null;
      item.segments = [];
      item.error = null;
      item.state = 'queued';
      repaired.add(item.id);
      await probeItem(item, { noStart: true });
    }
  }
  if (repaired.size) saveItems();

  // resume anything that was running (or start queued items if auto-start is on)
  let resume = false;
  for (const item of items) {
    if (!item.total) continue;
    if (item.state === 'paused') continue;
    if (repaired.has(item.id)) continue;
    if (item.state === 'scheduled') {
      if (!item.scheduledAt || item.scheduledAt <= Date.now()) {
        item.scheduledAt = null;
        item.state = 'running';
        resume = true;
      }
    } else if (item.state === 'queued' && settings.autoStart) {
      item.state = 'running';
      resume = true;
    } else if (item.state === 'running') {
      resume = true;
    }
  }
  if (resume) pump();
  render();
}

init();
