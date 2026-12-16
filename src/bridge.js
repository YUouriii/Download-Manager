// Browser bridge: when the UI is served by the dev server instead of Tauri,
// expose the same `window.__TAURI__.core.invoke` API that main.js expects.
(function () {
  if (window.__TAURI__ && window.__TAURI__.core) return;

  const invoke = async (cmd, args) => {
    const res = await fetch('/invoke', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cmd, args: args || {} }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || 'command failed');
    return data.value;
  };

  window.__TAURI__ = { core: { invoke } };
  window.__DM_BRIDGE__ = true;
})();
