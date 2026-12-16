// Shared between popup and service worker.
const AGENT = "http://127.0.0.1:7979";
const PREFIX = "import-map-override:";
const DISABLED_KEY = "import-map-overrides-disabled";

async function agent(path, method = "GET") {
  const res = await fetch(AGENT + path, { method });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Agent responded ${res.status}`);
  return body;
}

// These run inside the page (MAIN world) via chrome.scripting.executeScript.
function pageReadOverrides(prefix) {
  const overrides = {};
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k && k.startsWith(prefix)) overrides[k.slice(prefix.length)] = localStorage.getItem(k);
  }
  return { hasLib: !!window.importMapOverrides, overrides };
}

function pageSetOverrides(prefix, disabledKey, modules, url) {
  let disabled = [];
  try {
    disabled = JSON.parse(localStorage.getItem(disabledKey) || "[]");
  } catch {}
  for (const m of modules) {
    if (url) localStorage.setItem(prefix + m, url);
    else localStorage.removeItem(prefix + m);
  }
  disabled = disabled.filter((m) => !modules.includes(m));
  localStorage.setItem(disabledKey, JSON.stringify(disabled));
  return true;
}

function pageClearAll(prefix, disabledKey) {
  const keys = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k && k.startsWith(prefix)) keys.push(k);
  }
  keys.forEach((k) => localStorage.removeItem(k));
  localStorage.removeItem(disabledKey);
  return keys.length;
}

async function runInTab(tabId, func, args) {
  const [r] = await chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", func, args });
  return r && r.result;
}

async function setOverride(tabId, modules, url, reload = true) {
  await runInTab(tabId, pageSetOverrides, [PREFIX, DISABLED_KEY, modules, url || null]);
  if (reload) await chrome.tabs.reload(tabId);
}
