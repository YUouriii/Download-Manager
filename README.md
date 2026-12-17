# DM - a fast, queued, resumable download manager

A small Tauri (Rust + WebView2) desktop app. It splits each download into
several byte-range "segments", downloads them in parallel (up to a global
limit), resumes exactly where it stopped (pause / remove / app restart),
and runs downloads as a queue.

Everything is free, open source, no ads, no account.

## Features

- **Segmented downloads**: each file is split into N parts (default 6, max 32)
  and fetched concurrently via HTTP `Range` requests.
- **Queue**: downloads start in order; a global cap limits simultaneous
  transfers ("Max transfers").
- **Pause / resume**: pausing cancels in-flight transfers; the partial file
  is kept and the remaining byte ranges are re-fetched on resume.
- **Resume after restart**: items and completed segments are restored from
  `localStorage`; incomplete segments continue from the file size.
- **Settings dialog**: click **Settings** in the header to change max
  simultaneous transfers, segments per file, speed limit, default download
  folder (with Browse), and whether new downloads start automatically. A live
  header shows active transfers, queued items and total speed; each file has
  its own per-segment progress bars, size, speed, ETA and status badge.
- **Scheduled downloads**: set "Start at" in the add panel before adding a
  URL, or click **Schedule** on any queued/paused/error item. The file waits
  in the **Scheduled** state and starts automatically at that time (DM must
  be open). Schedules survive restarts; you can start early or change the
  time at any point.
- **Update detector + auto-download**: DM checks GitHub Releases for a newer
  version on startup (toggle in Settings). When one exists, a banner offers
  **Download & install**; optionally enable **Automatically download updates**
  to fetch the installer as soon as it is found while you still choose when
  to install. **Check now** is also in Settings.
- **Speed limit**: cap aggregate download speed (MB/s, 0 = unlimited).
- **Folder picker**: the `Browse` button opens the native folder dialog, or
  type a folder by hand; empty means your `Downloads` folder.
- **Browser capture**: a browser extension sends every download you click in
  Chrome / Edge / Brave / Opera / Vivaldi / Firefox to DM, which adds it to
  the queue and starts it automatically (see `extension/README.md`).
- **No CORS problems**: all HTTP work (probing, range fetching) happens in
  Rust via Tauri commands; the web UI only orchestrates.

## Project layout

```
D:\projects\dm
  package.json              npm scripts (tauri dev / tauri build / web)
  src/
    index.html              UI
    styles.css              dark theme styles
    main.js                 UI logic: queue, segments, persistence, bridge polling
    bridge.js               maps invoke() to the Node backend when outside Tauri
  server/
    server.mjs              dev backend (same commands as Rust) + extension bridge
  extension/
    manifest.json           browser extension (Chrome/Edge/Brave/Opera/Vivaldi)
    firefox-manifest.json   browser extension manifest for Firefox
    background.js           catches downloads and posts them to DM
    popup.html / popup.js   status + on/off toggle + DM address
    README.md               install instructions
  src-tauri/
    Cargo.toml              Rust deps (tauri, reqwest, tokio, serde, dialog)
    src/lib.rs              Tauri commands:
                            dm_probe, dm_start_task, dm_task_progress,
                            dm_cancel_task, dm_file_size, dm_pick_folder,
                            dm_open_install, dm_app_version, dm_check_update,
                            dm_download_update, dm_install_update,
                            default_download_dir
                            + local bridge on 127.0.0.1:8910 for the extension
```

## Prerequisites (Windows)

- Node.js (with npm)
- Rust (rustup) - https://rustup.rs
- Visual Studio 2022 Build Tools (C++ workload) - needed to link the Rust code

To install it, run in an elevated PowerShell:

`winget install Microsoft.VisualStudio.BuildTools -e --force`

## Run in the browser (no Rust/C++ build needed)

The same UI also runs against a small Node backend that implements the
same commands as the Rust side (`server/server.mjs`). The browser loads
`src/bridge.js`, which maps `window.__TAURI__.core.invoke` to that backend
when the page is not running inside Tauri.

```powershell
cd D:\projects\dm
npm run web
```

Then open http://127.0.0.1:8899/ (set `DM_PORT` to change the port). The
extension bridge listens on port 8910 in this mode too (`DM_EXT_PORT`).

Note: run either the desktop app or the web version, not both at the same
time - both use the local bridge port 8910 for the browser extension.

## Build & run (desktop app)

```powershell
cd D:\projects\dm
npm install
npm run tauri dev
```

Or build a release binary:

```powershell
npm run tauri build
```

The standalone executable is `src-tauri\target\release\dm.exe`; installers
(NSIS `.exe` / `.msi`) are written to `src-tauri\target\release\bundle\`
when bundling succeeds.

## Browser extension

Easiest way: click **Add to browser** in DM's header. DM opens a setup page in
your browser (also available at `http://127.0.0.1:8910/install` while DM runs)
that detects your browser, shows the exact address to open, and has copy
buttons for the extension folder. It turns green as soon as the extension
connects.

Manual install for Chrome / Edge / Brave / Opera / Vivaldi: open
`chrome://extensions` (or `edge://extensions`, `brave://extensions`, ...),
enable **Developer mode**, click **Load unpacked**, pick the `extension`
folder (when using the installed app, the files are written to
`%LOCALAPPDATA%\DM\extension`), and pin **DM**. See `extension/README.md` for
Firefox.

When you click a download in the browser, the extension cancels the browser
download, POSTs the URL to `http://127.0.0.1:8910/enqueue`, and DM adds it to
its list and starts it (queued behind "Max transfers"). If DM is not running,
the browser downloads normally. Clicking Download on several files in a row
queues all of them in DM.

## How it works

1. Add one or more URLs (one per line, or comma separated).
2. The app probes each URL for size and Range support, then splits the file
   into `Default segments` parts.
3. "Start queue" (or the Start button on a row) begins the downloads in
   order, respecting "Max transfers".
4. Each running segment reports its received byte count; completed
   segments are never re-downloaded, and pause/resume continues from the
   last known offset of every segment.

## Settings (persisted in localStorage)

- Max transfers (default 8)
- Default segments per file (default 6)
- Speed limit in MB/s (0 = unlimited)

A custom folder can be typed in the Folder field; otherwise the default is
your `Downloads` folder.


<!-- signed commit test -->
