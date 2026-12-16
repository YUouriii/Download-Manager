# DM browser extension

Catches downloads in your browser and sends them to the DM app, which adds
them to its queue (so every download you click lands in DM and runs in
parallel/queued, not in the browser).

It talks to DM's local bridge at `http://127.0.0.1:8910`. If DM is not
running, the browser downloads normally.

## Install (Chrome, Edge, Brave, Opera, Vivaldi)

1. Open `chrome://extensions` (or `edge://extensions`, `brave://extensions`, ...).
2. Turn on **Developer mode**.
3. Click **Load unpacked** and select this `extension` folder.
4. Pin **DM** to the toolbar. Click it to check the status: it should say
   "Connected" when the app is running.

## Install (Firefox)

1. Copy this `extension` folder somewhere (e.g. `D:\projects\dm\extension-firefox`).
2. Replace its `manifest.json` with `firefox-manifest.json`.
3. Open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on**
   and pick the `manifest.json` inside that folder.

## How it works

- `background.js` listens to `chrome.downloads.onCreated`.
- When a download starts, it POSTs `{ url, filename }` to
  `http://127.0.0.1:8910/enqueue` and cancels the browser's own download.
- The DM app polls `GET http://127.0.0.1:8910/pending` once a second, picks up
  new URLs, probes them and starts them automatically (subject to
  "Max transfers" and the rest of the queue).
- `blob:` / `data:` URLs cannot be fetched by DM, so those stay in the browser.

## Popup

- **Automatic capture** button: big toggle that turns automatic capturing of
  browser downloads on/off (on by default). When it is on, every download you
  click is sent to DM; when off, the browser handles downloads itself.
- Status dot: green "Connected" when DM is running, red "DM not running"
  otherwise.
- **DM address**: change the bridge address if you run DM on another port.
