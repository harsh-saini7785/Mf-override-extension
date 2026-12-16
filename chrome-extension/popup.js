const $ = (id) => document.getElementById(id);
let tab = null;
let pageInfo = { hasLib: false, overrides: {} };
let mfs = null; // null = agent unreachable
let jobs = {};
let logsFor = null;
const NATIVE_HOST = "com.mpokket.mf_agent";
let autoStarted = false;
let agentStarting = false;
let agentError = null;
let agentStale = false; // agent runs older code than agent/server.js on disk
let confirmFree = null; // MF id whose "Free port" was clicked once
const pending = {}; // MF id -> label of the action in flight ("stopping")
let painted = ""; // what the list currently shows, to skip identical repaints
let logText = "";

const SPINNER = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
// One ticker drives every spinner and timer, so repaints don't restart them.
setInterval(() => {
  const frame = SPINNER[Math.floor(Date.now() / 80) % SPINNER.length];
  for (const n of document.querySelectorAll(".spin")) n.textContent = frame;
  for (const n of document.querySelectorAll("[data-since]")) {
    const sec = Math.max(0, Math.floor((Date.now() - n.dataset.since) / 1000));
    n.textContent = sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m ${sec % 60}s`;
  }
}, 80);

const spinner = () => el("span", { className: "spin" });
function bar() {
  const n = el("div", { className: "bar" });
  n.style.setProperty("--sync", `-${Date.now() % 1200}ms`); // resume mid-slide after a repaint
  return n;
}

// Stops the agent and starts it again with the current code. Only servers the agent
// started itself are stopped; ones you started by hand keep running.
async function restartAgent() {
  agentStarting = true;
  render();
  try {
    await agent("/shutdown", "POST");
  } catch {}
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 200));
    try {
      await agent("/health");
    } catch {
      break; // port is free
    }
  }
  return startAgent();
}

// Asks Chrome to run the native host, which launches the agent in the background.
async function startAgent() {
  agentStarting = true;
  agentError = null;
  render();
  try {
    const r = await chrome.runtime.sendNativeMessage(NATIVE_HOST, { cmd: "start" });
    if (!r || !r.ok) agentError = (r && r.error) || "Agent failed to start";
  } catch (e) {
    agentError = /not found|forbidden/i.test(e.message)
      ? "Launcher not installed. Run once: bash ~/Documents/webjoureny-extension/native-host/install.sh, then reload the extension."
      : e.message;
  }
  agentStarting = false;
  refresh();
}

const el = (tag, props = {}, ...children) => {
  const n = Object.assign(document.createElement(tag), props);
  for (const c of children) if (c != null) n.append(c);
  return n;
};

async function refresh() {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  try {
    pageInfo = (await runInTab(tab.id, pageReadOverrides, [PREFIX])) || pageInfo;
    pageInfo.readable = true;
  } catch {
    pageInfo = { hasLib: false, overrides: {}, readable: false };
  }
  try {
    ({ mfs, stale: agentStale } = await agent("/mfs"));
  } catch {
    mfs = null;
  }
  ({ jobs = {} } = await chrome.storage.session.get("jobs"));
  if (!mfs && !autoStarted && !agentStarting) {
    autoStarted = true;
    return startAgent();
  }
  render();
  if (logsFor) showLogs(logsFor);
}

function banner(html) {
  $("banner").innerHTML = html || "";
  $("banner").classList.toggle("hidden", !html);
}

function render() {
  let host = "";
  try {
    host = new URL(tab.url).host;
  } catch {}
  $("page").textContent = `tab: ${host || (tab && tab.url) || "unknown"}`;
  $("page").title = (tab && tab.url) || "";

  const agentEl = $("agent");
  agentEl.className = "status " + (agentStarting ? "wait" : mfs ? "ok" : "bad");
  agentEl.replaceChildren(...(agentStarting ? [spinner(), " starting agent"] : [mfs ? "agent online" : "agent offline"]));
  $("stopAgent").disabled = !mfs;
  $("stopAll").disabled = !mfs;
  $("clearAll").disabled = !pageInfo.readable;

  if (!mfs) {
    banner(agentStarting ? "Starting agent…" : agentError ? "" : "Agent is not running.");
    if (!agentStarting) {
      if (agentError) $("banner").append(el("div", { textContent: agentError }));
      $("banner").append(" ", el("button", { className: "primary", textContent: "Start agent", onclick: startAgent }));
    }
  } else if (agentStale) {
    banner("The agent is running old code (agent/server.js changed since it started). ");
    $("banner").append(el("button", { className: "primary", textContent: "Restart agent", onclick: restartAgent }));
  } else if (!pageInfo.readable) {
    banner("This tab can't be scripted. Open the CWJ site (stg / uat / localhost:9000) first.");
  } else if (!pageInfo.hasLib) {
    banner("<b>import-map-overrides</b> isn't loaded on this page, so overrides will have no effect here. Use a staging/UAT build.");
  } else banner("");

  renderList();
}

const isUp = (mf) => mf.status === "running" || mf.status === "external";

function renderList() {
  const key = JSON.stringify([mfs, jobs, pageInfo, pending, confirmFree, agentStarting, $("filter").value]);
  if (key === painted) return;
  painted = key;

  const list = $("list");
  const scroll = list.scrollTop;
  const query = $("filter").value.trim().toLowerCase();
  const matches = (...fields) => !query || fields.join(" ").toLowerCase().includes(query);
  const all = mfs || [];
  const isActive = (mf) => isUp(mf) || mf.status === "starting" || mf.status === "port-busy" || jobs[mf.id] || overrideOf(mf);
  const shown = all.filter((mf) => matches(mf.label, mf.id, mf.port, ...mf.modules));
  const active = shown.filter(isActive);
  const idle = shown.filter((mf) => !isActive(mf));
  const stray = strayOverrides().filter(([name, url]) => matches(name, url));

  const up = all.filter(isUp).length;
  const overridden = all.filter(overrideOf).length + strayOverrides().length;
  $("summary").replaceChildren(el("b", { textContent: up }), " running · ", el("b", { textContent: overridden }), " overridden · ", el("b", { textContent: all.length }), " apps");

  list.replaceChildren();
  const group = (title, rows) => {
    if (rows.length) list.append(el("div", { className: "group", textContent: `# ${title} (${rows.length})` }), ...rows);
  };
  group("active", active.map(renderMf));
  group("overrides set by hand", stray.map(renderStray));
  group("available", idle.map(renderMf));
  if (!list.childElementCount) {
    list.append(
      agentStarting
        ? el("div", { className: "empty" }, spinner(), " starting agent…", bar())
        : el("div", { className: "empty", textContent: query ? `no match for "${query}"` : "nothing to show" }),
    );
  }
  list.scrollTop = scroll;
}

function overrideOf(mf) {
  // Overridden when any of the MF's module names points somewhere in this tab.
  const hit = mf.modules.find((m) => pageInfo.overrides[m]);
  return hit ? pageInfo.overrides[hit] : null;
}

const TONE = { running: "ok", external: "ok", starting: "wait", overriding: "wait", stopping: "wait", error: "bad", "port-busy": "bad" };

function renderMf(mf) {
  const job = jobs[mf.id];
  const busy = job && job.phase !== "error";
  const ov = overrideOf(mf);
  const status = pending[mf.id] || (busy ? job.phase : job ? "error" : mf.status);
  const tone = TONE[status] || "";
  const loading = tone === "wait";
  const canRun = pageInfo.readable && mf.repoExists;

  const badge = el("span", { className: "status " + tone });
  if (loading) badge.append(spinner(), ` ${status} `);
  else badge.textContent = status;
  if (busy) {
    const timer = el("span");
    timer.dataset.since = job.at;
    badge.append(timer);
  }

  const meta = el("div", { className: "meta" }, el("span", { className: "port", textContent: `:${mf.port}` }), ` ${mf.modules[0]}`);
  if (ov) meta.append(" · ", el("span", { className: "ov", textContent: ov === mf.url ? "✓ overridden" : "✓ overridden → " + ov }));
  if (!mf.repoExists) meta.append(" · ", el("span", { className: "hint", textContent: "repo missing" }));
  else if (mf.depsInstalled === false) meta.append(" · ", el("span", { className: "hint", textContent: "run npm install" }));

  const actions = el("div", { className: "actions" });
  const serverUp = isUp(mf);
  // Server down: offer to start it, even if the tab still has the override from before.
  if (!serverUp || !ov) {
    actions.append(
      el("button", {
        className: "primary",
        textContent: serverUp ? "Override" : "▶ Start & Override",
        disabled: busy || !canRun || mf.status === "port-busy" || mf.status === "starting",
        onclick: async () => {
          await chrome.runtime.sendMessage({ type: "startAndOverride", id: mf.id, tabId: tab.id });
          if (!serverUp) showLogs(mf.id);
          setTimeout(refresh, 200);
        },
      }),
    );
  }
  if (ov) {
    actions.append(
      el("button", {
        textContent: "Remove override",
        disabled: busy || !pageInfo.readable,
        onclick: () => act(() => setOverride(tab.id, mf.modules, null), mf.id, "removing"),
      }),
    );
  }
  // Stop any server on the MF's port, whether the agent started it or not. The agent
  // stops its own child, then kills whatever still listens on the port.
  const up = mf.managed || ["running", "starting", "external", "port-busy"].includes(mf.status);
  if (up) {
    // port-busy means some other program holds the port, so ask for a second click.
    const needsConfirm = mf.status === "port-busy" && !mf.managed;
    const armed = confirmFree === mf.id;
    actions.append(
      el("button", {
        className: armed ? "danger" : "warn",
        textContent: armed ? `Kill :${mf.port}?` : "■ Stop",
        title: `Stop the server on port ${mf.port}`,
        disabled: !!pending[mf.id],
        onclick: () => {
          if (needsConfirm && !armed) {
            confirmFree = mf.id;
            render();
            setTimeout(() => {
              if (confirmFree === mf.id) (confirmFree = null), render();
            }, 4000);
            return;
          }
          confirmFree = null;
          act(() => agent(`/mfs/${mf.id}/free-port`, "POST"), mf.id, "stopping");
        },
      }),
    );
  }
  actions.append(el("button", { className: "link", textContent: "logs", onclick: () => (logsFor === mf.id ? hideLogs() : showLogs(mf.id)) }));

  const name = el("div", { className: "name" }, mf.label, badge);
  const row = el("div", { className: `row ${tone}` }, el("div", { className: "row-main" }, el("div", { className: "row-text" }, name, meta), actions));
  if (loading) row.append(bar());
  if (job && job.phase === "error") {
    row.append(
      el("div", { className: "err" }, `✗ ${job.error} `,
        el("button", { className: "link", textContent: "dismiss", onclick: () => act(() => chrome.runtime.sendMessage({ type: "clearJob", id: mf.id })) })),
    );
  }
  return row;
}

// Overrides in the page that no configured MF owns (set by hand, or agent offline).
function strayOverrides() {
  const known = new Set((mfs || []).flatMap((m) => m.modules));
  return Object.entries(pageInfo.overrides).filter(([name]) => !known.has(name));
}

function renderStray([name, url]) {
  return el("div", { className: "row ok" },
    el("div", { className: "row-main" },
      el("div", { className: "row-text" }, el("div", { className: "name", textContent: name }), el("div", { className: "meta", textContent: url })),
      el("div", { className: "actions" },
        el("button", { textContent: "Remove override", onclick: () => act(() => setOverride(tab.id, [name], null)) }))));
}

function logTone(line) {
  if (/^\s*\[|^\s*>/.test(line)) return "sys";
  if (/error|failed|EADDRINUSE|EMFILE|✖/i.test(line)) return "bad";
  if (/warn/i.test(line)) return "wait";
  if (/compiled successfully|compiled in|ready/i.test(line)) return "ok";
  return "";
}

async function showLogs(id) {
  const pre = $("logs");
  const opened = logsFor !== id || $("console").classList.contains("hidden");
  const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 10;
  logsFor = id;
  $("logsTitle").textContent = `$ tail -f ${id}`;
  $("console").classList.remove("hidden");
  if (opened) {
    pre.replaceChildren(spinner(), " loading logs…");
    logText = "";
  }
  let lines;
  try {
    const { logs } = await agent(`/mfs/${id}/logs`);
    lines = logs.length ? logs : ["(no output yet — only servers started by the agent have logs)"];
  } catch (e) {
    lines = [e.message];
  }
  if (logsFor !== id) return; // closed or switched while loading
  const text = lines.join("\n").replace(/\x1b\[[0-9;]*m/g, "");
  if (text === logText) return;
  logText = text;
  pre.replaceChildren(...text.split("\n").map((l) => el("div", { className: logTone(l), textContent: l || " " })));
  if (atBottom || opened) pre.scrollTop = pre.scrollHeight;
}

function hideLogs() {
  logsFor = null;
  $("console").classList.add("hidden");
}

// Runs a button action; with an id, that row shows a loader until it finishes.
async function act(fn, id, label) {
  if (id) {
    pending[id] = label;
    renderList();
  }
  let error = null;
  try {
    await fn();
  } catch (e) {
    error = e.message;
  }
  if (id) delete pending[id];
  await refresh();
  if (error) banner(error);
}

$("clearAll").onclick = () =>
  act(async () => {
    await runInTab(tab.id, pageClearAll, [PREFIX, DISABLED_KEY]);
    await chrome.tabs.reload(tab.id);
  });
$("stopAll").onclick = () => act(() => agent("/stop-all", "POST"));
$("filter").oninput = renderList;
$("closeLogs").onclick = hideLogs;
$("copyLogs").onclick = () => navigator.clipboard.writeText(logText);
$("stopAgent").onclick = () => {
  autoStarted = true; // don't immediately start it again
  act(() => agent("/shutdown", "POST"));
};

refresh();
setInterval(refresh, 1500);
