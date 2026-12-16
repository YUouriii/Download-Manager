const tauriApi = window.__TAURI__ && window.__TAURI__.core;
const invoke = tauriApi ? tauriApi.invoke : async () => {
  throw new Error('Tauri API not available (run inside the app)');
};

// ---------- constants / state ----------
const LS_ITEMS = 'dm.items.v1';
const LS_SETTINGS = 'dm.settings.v1';
const BRIDGE_URL = 'http://127.0.0.1:8910';
const DEFAULT_SETTINGS = { maxTransfers: 8, defaultSegCount: 6, speedLimit: 0, folder: '', autoStart: true };

let settings = loadSettings();
let items = [];
let tasks = new Map(); // taskId -> {itemId, segIndex, filePath, end, base}
let activeCount = 0;
let defaultFolder = '';
let queueStarted = false;

// ---------- settings ----------
function loadSettings() {
  let raw = null;
  try {
    raw = JSON.parse(localStorage.getItem(LS_SETTINGS));
  } catch (e) {
    raw = null;
  }
  const s = Object.assign({}, DEFAULT_SETTINGS, raw || {});
  s.maxTransfers = clampInt(s.maxTransfers, 1, 64, 8);
  s.defaultSegCount = clampInt(s.defaultSegCount, 1, 32, 6);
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
  if (inp) inp.placeholder = 'Default: ' + (effectiveDefaultFolder() || 'Downloads');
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
      if (!noStart && item.state === 'queued' && !item.waitForQueue && (settings.autoStart || queueStarted)) {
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
async function addUrls(text, opts) {
  const forceQueued = !!(opts && opts.forceQueued);
  const urls = text.split(/\r?\n|,/).map((s) => s.trim()).filter(Boolean);
  if (!urls.length) return;
  const folderInput = document.getElementById('folder-input');
  const folder = (folderInput && folderInput.value.trim()) || effectiveDefaultFolder();
  for (const url of urls) {
    const item = makeItem(url, folder);
    if (forceQueued) {
      item.state = 'queued';
      item.waitForQueue = true;
    }
    items.push(item);
    render();
    await probeItem(item, forceQueued ? { noStart: true } : undefined);
    if (forceQueued) {
      item.state = 'queued';
      item.waitForQueue = true;
    }
    saveItems();
    render();
  }
  if (forceQueued) {
    queueStarted = true;
    const anyRunning = items.some((i) => i.state === 'running');
    if (!anyRunning) {
      // nothing running: start queued items now (no "current" to wait for)
      for (const it of items) {
        if (it.state === 'queued' && it.total && it.waitForQueue) {
          it.state = 'running';
          it.waitForQueue = false;
        }
      }
      pump();
    }
    // if something is running, leave waitForQueue true; auto-continue will start them when slots free
  } else {
    pump();
  }
}

// ---------- task management ----------
function segIsBusy(itemId, segIndex) {
  for (const t of tasks.values()) {
    if (t.itemId === itemId && t.segIndex === segIndex) return true;
  }
  return false;
}

let pumping = false;
async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    let progress = true;
    while (activeCount < settings.maxTransfers && progress) {
      progress = false;
      for (const item of items) {
        if (activeCount >= settings.maxTransfers) break;
        if (item.state !== 'running') continue;
        const filePath = joinPath(item.folder, item.fileName);
        for (let i = 0; i < item.segments.length; i++) {
          if (activeCount >= settings.maxTransfers) break;
          const seg = item.segments[i];
          if (seg.done) continue;
          const have = Math.max(0, seg.received || 0);
          const start = seg.start + have;
          if (start >= seg.end) {
            seg.done = true;
            progress = true;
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
            tasks.set(taskId, { itemId: item.id, segIndex: i, filePath, end: seg.end, base: have });
            activeCount++;
            progress = true;
          } catch (e) {
            console.error(e);
          }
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

function startQueue() {
  queueStarted = true;
  for (const item of items) {
    if (item.state === 'queued' && item.total) {
      item.state = 'running';
      item.waitForQueue = false;
    }
  }
  pump();
  render();
}

// ---------- polling ----------
function startPolling() {
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      for (const [taskId, task] of Array.from(tasks)) {
        let prog = null;
        try {
          prog = await invoke('dm_task_progress', { task_id: taskId });
        } catch (e) {
          prog = null;
        }
        const item = items.find((i) => i.id === task.itemId);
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
      // auto-continue queue: if queueStarted and there are queued items, start them when slots available
      if (queueStarted) {
        for (const item of items) {
          if (item.state === 'queued' && item.total && !item.paused) {
            item.state = 'running';
            item.waitForQueue = false;
          }
        }
      }
      await pump();
      saveItems();
      render();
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
  const folder = (folderInput && folderInput.value.trim()) || effectiveDefaultFolder();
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
  queueStarted = true;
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

const STATE_LABELS = { queued: 'Queued', running: 'Downloading', paused: 'Paused', done: 'Done', error: 'Error' };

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
function render() {
  const list = document.getElementById('list');
  let html = '';
  let totalSpeed = 0;
  let queuedCount = 0;
  let activeItems = 0;

  for (const item of items) {
    const total = item.total || 0;
    const received = itemReceived(item);
    const percent = total > 0 ? Math.min(100, (received / total) * 100) : 0;
    const state = STATE_LABELS[item.state] ? item.state : 'queued';
    if (state === 'queued') queuedCount++;
    if (state === 'running') {
      activeItems += 1;
      totalSpeed += item.speed || 0;
    }

    let segsHtml = '';
    if (item.segments.length) {
      for (const seg of item.segments) {
        const len = seg.end - seg.start;
        const got = seg.done ? len : Math.min(seg.received || 0, len);
        const pct = len > 0 ? (got / len) * 100 : 0;
        segsHtml += '<span class="seg" title="' + Math.round(pct) + '%"><i style="width:' + pct.toFixed(1) + '%"></i></span>';
      }
    } else {
      segsHtml = '<span class="seg"><i style="width:' + percent.toFixed(1) + '%"></i></span>';
    }

    const actions = [];
    if (state === 'queued') {
      actions.push('<button data-act="start" data-id="' + item.id + '">Start</button>');
    } else if (state === 'running') {
      actions.push('<button data-act="pause" data-id="' + item.id + '">Pause</button>');
    } else if (state === 'paused') {
      actions.push('<button data-act="resume" data-id="' + item.id + '">Resume</button>');
    } else if (state === 'error') {
      actions.push('<button data-act="retry" data-id="' + item.id + '">Retry</button>');
    }
    actions.push('<button class="danger" data-act="cancel" data-id="' + item.id + '">Remove</button>');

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
    if (state === 'queued' && !settings.autoStart) meta.push('<span>press Start to begin</span>');
    if (state === 'error' && item.error) meta.push('<span class="err">' + escapeHtml(item.error) + '</span>');

    const rowClass = 'item' + (state === 'paused' ? ' paused' : '') + (state === 'done' ? ' done' : '') + (state === 'error' ? ' error' : '');

    html += '<div class="' + rowClass + '">' +
      '<div class="item-main">' +
      '<div class="item-top">' +
      '<span class="item-name" title="' + escapeHtml(item.fileName) + '">' + escapeHtml(item.fileName) + '</span>' +
      '<span class="badge ' + state + '">' + STATE_LABELS[state] + '</span>' +
      '</div>' +
      '<div class="segs">' + segsHtml + '</div>' +
      '<div class="item-meta">' + meta.join('') + '</div>' +
      '</div>' +
      '<div class="actions">' + actions.join('') + '</div>' +
      '</div>';
  }

  list.innerHTML = html;

  const empty = document.getElementById('empty');
  if (empty) empty.style.display = items.length ? 'none' : '';

  const statActive = document.getElementById('stat-active');
  const statQueued = document.getElementById('stat-queued');
  const statSpeed = document.getElementById('stat-speed');
  if (statActive) statActive.textContent = String(activeItems);
  if (statQueued) statQueued.textContent = String(queuedCount);
  if (statSpeed) statSpeed.textContent = formatSpeed(totalSpeed);

  list.querySelectorAll('button[data-act]').forEach((b) => {
    b.addEventListener('click', async () => {
      const id = b.dataset.id;
      const item = items.find((i) => i.id === id);
      if (!item) return;
      const act = b.dataset.act;
      if (act === 'start') {
        item.state = 'running';
        pump();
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
    });
  });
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
  settings.maxTransfers = clampInt(document.getElementById('set-maxtrans').value, 1, 64, 8);
  settings.defaultSegCount = clampInt(document.getElementById('set-seg').value, 1, 32, 6);
  settings.speedLimit = Math.max(0, Number(document.getElementById('set-speed').value) || 0);
  settings.folder = document.getElementById('set-folder').value.trim();
  settings.autoStart = document.getElementById('set-autostart').checked;
  saveSettings();
  refreshFolderPlaceholder();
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
  const addQueueBtn = document.getElementById('add-queue-btn');
  if (addQueueBtn) {
    addQueueBtn.addEventListener('click', () => {
      const t = urlInput.value;
      if (t.trim()) {
        addUrls(t, { forceQueued: true });
        urlInput.value = '';
      }
    });
  }
  urlInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') triggerAdd();
  });
  document.getElementById('start-queue').addEventListener('click', startQueue);
  document.getElementById('browse-btn').addEventListener('click', () => pickFolderInto('folder-input'));
  document.getElementById('settings-btn').addEventListener('click', openSettings);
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
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeSettings();
  });

  startPolling();
  startBridgePolling();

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
    if (item.state === 'queued' && settings.autoStart) {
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
