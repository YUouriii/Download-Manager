// DM dev server: serves the UI from src/ and implements the same commands the
// Tauri/Rust backend exposes, so the app runs without MSVC/WebView2.
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'src');
const PORT = Number(process.env.DM_PORT || 8899);
const EXT_PORT = Number(process.env.DM_EXT_PORT || 8910);
const APP_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const UPDATE_REPO = 'YUouriii/Download-Manager';

function versionTuple(v) {
  const core = String(v || '').trim().replace(/^v/i, '').split(/[-+]/)[0];
  const parts = core.split('.').map((n) => parseInt(n, 10) || 0);
  return [parts[0] || 0, parts[1] || 0, parts[2] || 0];
}

function cmpVersion(a, b) {
  const x = versionTuple(a);
  const y = versionTuple(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

// items pushed here by the browser extension (GET /pending drains it)
const pending = [];
const recentUrls = new Map(); // url -> timestamp, to drop duplicate hand-offs
const EXT_DIR = path.join(ROOT, 'extension');
let lastHello = null; // { version, at } from the extension

function pushPending(url, filename) {
  if (typeof url !== 'string') return false;
  if (!/^https?:\/\//i.test(url)) return false;
  const now = Date.now();
  const seen = recentUrls.get(url);
  if (seen && now - seen < 10000) return false;
  recentUrls.set(url, now);
  if (recentUrls.size > 200) {
    for (const [u, t] of recentUrls) if (now - t > 60000) recentUrls.delete(u);
  }
  pending.push({ url, filename: filename || null });
  return true;
}

// Pull a file name out of a Content-Disposition header (filename* or filename).
function fileNameFromDisposition(header) {
  if (!header) return null;
  const star = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(header);
  if (star) {
    try { return decodeURIComponent(star[2].trim().replace(/^"|"$/g, '')); } catch { /* fall through */ }
  }
  const plain = /filename\s*=\s*"((?:[^"\\]|\\.)*)"/i.exec(header) || /filename\s*=\s*([^;]+)/i.exec(header);
  if (plain) return plain[1].replace(/\\(.)/g, '$1').trim();
  return null;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

// ---------- task registry ----------
const tasks = new Map(); // id -> { received, length, done, controller, error, endedAt }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pruneTasks() {
  const now = Date.now();
  for (const [id, t] of tasks) {
    if (t.done && t.endedAt && now - t.endedAt > 300000) tasks.delete(id);
  }
}

async function runTask(task) {
  const { url, start, end, filePath, speedLimit } = task;
  const controller = new AbortController();
  task.controller = controller;
  const length = end - start;
  let fh = null;
  try {
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    fh = await fsp.open(filePath, 'r+').catch(() => fsp.open(filePath, 'w+'));

    const res = await fetch(url, {
      headers: { Range: `bytes=${start}-${end - 1}` },
      signal: controller.signal,
      redirect: 'follow',
    });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);

    let pos = start;
    let skip = res.status === 200 ? start : 0;
    const reader = res.body.getReader();
    const t0 = Date.now();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      let buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      if (skip > 0) {
        const n = Math.min(skip, buf.length);
        skip -= n;
        buf = buf.subarray(n);
        if (!buf.length) continue;
      }
      if (pos + buf.length > end) buf = buf.subarray(0, end - pos);
      if (!buf.length) break;

      let off = 0;
      while (off < buf.length) {
        const { bytesWritten } = await fh.write(buf, off, buf.length - off, pos + off);
        off += bytesWritten;
      }
      pos += buf.length;
      task.received = pos - start;
      if (pos >= end) break;

      if (speedLimit > 0) {
        const elapsed = (Date.now() - t0) / 1000;
        const target = task.received / speedLimit;
        if (target > elapsed) await sleep((target - elapsed) * 1000);
      }
    }
  } catch (err) {
    if (err && err.name === 'AbortError') {
      // paused/removed: keep what we have
    } else {
      task.error = String((err && err.message) || err);
      console.error(`[task] ${task.id}: ${task.error}`);
    }
  } finally {
    if (fh) await fh.close().catch(() => {});
    task.done = true;
    task.endedAt = Date.now();
    task.controller = null;
    if (!task.error && task.received >= length) task.complete = true;
  }
}

// ---------- commands ----------
const commands = {
  async dm_probe({ url }) {
    const res = await fetch(url, {
      headers: { Range: 'bytes=0-0' },
      redirect: 'follow',
    });
    const filename = fileNameFromDisposition(res.headers.get('content-disposition'));
    if (res.status === 206) {
      const cr = res.headers.get('content-range') || '';
      const total = Number(cr.split('/').pop());
      try { await res.body?.cancel(); } catch {}
      if (Number.isFinite(total) && total > 0) {
        return { size: total, range_ok: true, filename };
      }
    }
    if (res.status === 200) {
      const len = Number(res.headers.get('content-length'));
      try { await res.body?.cancel(); } catch {}
      if (Number.isFinite(len) && len > 0) return { size: len, range_ok: false, filename };
    }
    try { await res.body?.cancel(); } catch {}
    return { size: null, range_ok: false, filename };
  },

  async dm_start_task(args) {
    const url = args.url;
    const start = Number(args.start);
    const end = Number(args.end);
    const filePath = args.file_path ?? args.filePath;
    const speedLimit = Number(args.speed_limit ?? args.speedLimit ?? 0);
    const id = 't' + Math.random().toString(36).slice(2) + Date.now().toString(36);
    const task = { id, url, start, end, filePath, speedLimit, received: 0, done: false, error: null };
    tasks.set(id, task);
    pruneTasks();
    runTask(task);
    return id;
  },

  dm_task_progress(args) {
    const t = tasks.get(args.task_id ?? args.taskId);
    if (!t) return { received: 0, done: true, error: null };
    return { received: t.received || 0, done: !!t.done, error: t.error || null };
  },

  dm_cancel_task(args) {
    const t = tasks.get(args.task_id ?? args.taskId);
    if (!t) return null;
    try { t.controller?.abort(); } catch {}
    t.done = true;
    t.endedAt = Date.now();
    return null;
  },

  async dm_file_size({ path: p }) {
    try {
      const st = await fsp.stat(p);
      return st.size;
    } catch {
      return 0;
    }
  },

  default_download_dir() {
    return path.join(process.env.USERPROFILE || ROOT, 'Downloads');
  },

  async dm_open_install() {
    const url = `http://127.0.0.1:${EXT_PORT}/install`;
    try {
      const child = spawn('cmd.exe', ['/c', 'start', '', url], { windowsHide: true, detached: true, stdio: 'ignore' });
      child.unref();
    } catch { /* ignore */ }
    return url;
  },

  dm_app_version() {
    return APP_VERSION;
  },

  async dm_check_update() {
    const res = await fetch(`https://api.github.com/repos/${UPDATE_REPO}/releases/latest`, {
      headers: { 'user-agent': 'DM-Updater', accept: 'application/vnd.github+json' },
    });
    if (res.status === 404) {
      return { available: false, current: APP_VERSION, latest: APP_VERSION, url: '', notes: '', asset_url: null, asset_name: null };
    }
    if (!res.ok) throw new Error(`GitHub returned ${res.status}`);
    const rel = await res.json();
    const latest = String(rel.tag_name || '').replace(/^v/i, '');
    const assets = Array.isArray(rel.assets) ? rel.assets : [];
    const pick =
      assets.find((a) => /-setup\.exe$/i.test(a.name)) ||
      assets.find((a) => /\.exe$/i.test(a.name)) ||
      assets.find((a) => /\.msi$/i.test(a.name));
    return {
      available: cmpVersion(latest, APP_VERSION) > 0,
      current: APP_VERSION,
      latest,
      url: rel.html_url || '',
      notes: rel.body || '',
      asset_url: pick ? pick.browser_download_url : null,
      asset_name: pick ? pick.name : null,
    };
  },

  async dm_download_update({ url, name }) {
    if (!/^https:\/\//i.test(url)) throw new Error('update URL must be https');
    const res = await fetch(url, { headers: { 'user-agent': 'DM-Updater' }, redirect: 'follow' });
    if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
    const dir = path.join(os.tmpdir(), 'dm-update');
    await fsp.mkdir(dir, { recursive: true });
    const safe = name && !/[\\/]/.test(name) ? name : 'DM-update.exe';
    const file = path.join(dir, safe);
    await fsp.writeFile(file, Buffer.from(await res.arrayBuffer()));
    return file;
  },

  dm_install_update({ path: p }) {
    if (!fs.existsSync(p)) throw new Error('installer not found');
    if (/\.msi$/i.test(p)) {
      spawn('msiexec', ['/i', p, '/qn', '/norestart'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else {
      spawn(p, ['/S'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    }
    return null;
  },

  dm_pick_folder() {
    return new Promise((resolve) => {
      const script = [
        'Add-Type -AssemblyName System.Windows.Forms',
        '$owner = New-Object System.Windows.Forms.Form',
        '$owner.TopMost = $true',
        '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
        "$d.Description = 'Select download folder'",
        "$d.SelectedPath = [Environment]::GetFolderPath('UserProfile') + '\\Downloads'",
        "if ($d.ShowDialog($owner) -eq 'OK') { [Console]::Out.Write($d.SelectedPath) }",
      ].join('; ');
      let out = '';
      const p = spawn('powershell.exe', ['-NoProfile', '-STA', '-Command', script], { windowsHide: true });
      p.stdout.on('data', (d) => { out += d.toString(); });
      p.on('close', () => resolve(out.trim() || null));
      p.on('error', () => resolve(null));
    });
  },
};

// ---------- extension bridge (http://127.0.0.1:8910) ----------
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
  'access-control-allow-private-network': 'true',
  'cache-control': 'no-store',
};

function extSend(res, code, body) {
  const data = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(code, { ...CORS, 'content-type': 'application/json; charset=utf-8' });
  res.end(data);
}

const extServer = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS);
    res.end();
    return;
  }
  const pathname = new URL(req.url, 'http://x').pathname;
  if (req.method === 'GET' && pathname === '/health') {
    extSend(res, 200, {
      ok: true,
      app: 'DM',
      pending: pending.length,
      extensionDir: EXT_DIR,
      extension: lastHello ? { version: lastHello.version, seenAgoMs: Date.now() - lastHello.at } : null,
    });
    return;
  }
  if (req.method === 'GET' && pathname === '/install') {
    try {
      const html = await fsp.readFile(path.join(SRC, 'install.html'));
      res.writeHead(200, { ...CORS, 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
    } catch {
      res.writeHead(404, CORS).end('install page missing');
    }
    return;
  }
  if (req.method === 'POST' && pathname === '/hello') {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let version = '';
      try { version = String(JSON.parse(raw || '{}').version || ''); } catch { /* ignore */ }
      lastHello = { version, at: Date.now() };
      extSend(res, 200, { ok: true });
    });
    return;
  }
  if (req.method === 'GET' && pathname === '/pending') {
    const list = pending.splice(0, pending.length);
    extSend(res, 200, list);
    return;
  }
  if (req.method === 'POST' && pathname === '/enqueue') {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let added = 0;
      try {
        const body = JSON.parse(raw || '{}');
        if (body.url && pushPending(body.url, body.filename)) added++;
        if (Array.isArray(body.urls)) {
          for (const u of body.urls) if (pushPending(u)) added++;
        }
      } catch {
        extSend(res, 400, { ok: false, error: 'bad json' });
        return;
      }
      extSend(res, 200, { ok: true, added });
    });
    return;
  }
  extSend(res, 404, { ok: false, error: 'not found' });
});

// ---------- http ----------
function sendJson(res, code, body) {
  const data = JSON.stringify(body);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(data);
}

async function serveStatic(req, res) {
  let rel = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.join(SRC, rel);
  if (!file.startsWith(SRC)) {
    res.writeHead(403).end('forbidden');
    return;
  }
  try {
    const data = await fsp.readFile(file);
    res.writeHead(200, {
      'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'cache-control': 'no-store',
    });
    res.end(data);
  } catch {
    res.writeHead(404).end('not found');
  }
}

const server = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/invoke') {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      let payload;
      try {
        payload = JSON.parse(raw || '{}');
      } catch {
        sendJson(res, 400, { ok: false, error: 'bad json' });
        return;
      }
      const fn = commands[payload.cmd];
      if (!fn) {
        sendJson(res, 404, { ok: false, error: `unknown command ${payload.cmd}` });
        return;
      }
      try {
        const value = await fn(payload.args || {});
        sendJson(res, 200, { ok: true, value });
      } catch (err) {
        sendJson(res, 200, { ok: false, error: String((err && err.message) || err) });
      }
    });
    return;
  }
  if (req.method === 'GET') {
    serveStatic(req, res);
    return;
  }
  res.writeHead(405).end('method not allowed');
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`DM running at http://127.0.0.1:${PORT}/`);
});
extServer.listen(EXT_PORT, '127.0.0.1', () => {
  console.log(`DM extension bridge listening at http://127.0.0.1:${EXT_PORT}/`);
});
