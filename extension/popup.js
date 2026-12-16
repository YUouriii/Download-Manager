const DEFAULT_APP = 'http://127.0.0.1:8910';
const $ = (id) => document.getElementById(id);

let state = { dmEnabled: true, dmAppUrl: DEFAULT_APP };
let online = false;

async function checkHealth(url) {
  try {
    const base = String(url || DEFAULT_APP).replace(/\/+$/, '');
    const res = await fetch(base + '/health', { cache: 'no-store' });
    const data = await res.json();
    return !!(data && data.ok);
  } catch (e) {
    return false;
  }
}

function paint() {
  const enabled = !!state.dmEnabled;
  const toggle = $('toggle');
  toggle.classList.toggle('on', enabled);
  toggle.classList.toggle('off', !enabled);
  $('toggle-title').textContent = enabled ? 'Automatic capture: ON' : 'Automatic capture: OFF';
  $('toggle-sub').textContent = enabled
    ? 'Every download you click goes to DM. Click to turn off.'
    : 'Click to turn on and send downloads to DM.';

  const dot = $('dot');
  dot.className = 'dot ' + (online ? 'on' : 'off');
  if (online) $('status').textContent = enabled ? 'Connected' : 'Connected (capture off)';
  else $('status').textContent = 'DM not running';
}

chrome.storage.local.get({ dmEnabled: true, dmAppUrl: DEFAULT_APP }, async (cfg) => {
  state.dmEnabled = !!cfg.dmEnabled;
  state.dmAppUrl = cfg.dmAppUrl || DEFAULT_APP;
  $('appurl').value = state.dmAppUrl;
  paint();
  online = await checkHealth(state.dmAppUrl);
  paint();
});

$('toggle').addEventListener('click', () => {
  state.dmEnabled = !state.dmEnabled;
  chrome.storage.local.set({ dmEnabled: state.dmEnabled });
  paint();
});

$('save').addEventListener('click', async () => {
  const url = $('appurl').value.trim() || DEFAULT_APP;
  state.dmAppUrl = url;
  $('appurl').value = url;
  chrome.storage.local.set({ dmAppUrl: url });
  online = await checkHealth(url);
  paint();
});
