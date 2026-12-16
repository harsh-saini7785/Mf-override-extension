#!/usr/bin/env node
// MF override agent: starts/stops micro-frontend dev servers on request from the
// Chrome extension. Listens on 127.0.0.1 only and refuses requests from web pages
// (any Origin that is not a browser extension), so a site you visit cannot make it
// spawn processes.

const http = require("http");
const fs = require("fs");
const path = require("path");
const { spawn, execFile } = require("child_process");

const CONFIG_PATH = process.env.MF_CONFIG || path.join(__dirname, "mf.config.json");
const config = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
const AGENT_PORT = Number(process.env.MF_AGENT_PORT || config.agentPort || 7979);
const LOG_LINES = 400;
// Lets the popup notice that this file changed since the agent started (old code running).
const BOOT_MTIME = fs.statSync(__filename).mtimeMs;
const isStale = () => {
  try {
    return fs.statSync(__filename).mtimeMs !== BOOT_MTIME;
  } catch {
    return false;
  }
};

// id -> { child, status, logs[], startedAt, exitCode }
const state = new Map();
for (const mf of config.mfs) state.set(mf.id, { child: null, status: "stopped", logs: [] });

const findMf = (id) => config.mfs.find((m) => m.id === id);
const repoPath = (mf) => path.resolve(config.reposRoot, mf.repo);
const hasRepo = (mf) => fs.existsSync(path.join(repoPath(mf), "package.json"));
const hasDeps = (mf) => fs.existsSync(path.join(repoPath(mf), "node_modules"));
const bundleUrl = (mf) => `http://localhost:${mf.port}/${mf.file}`;

function pushLog(s, chunk) {
  const lines = chunk.toString().replace(/\x1b\[[0-9;]*m/g, "").split(/\r?\n/);
  for (const line of lines) if (line.trim()) s.logs.push(line);
  if (s.logs.length > LOG_LINES) s.logs.splice(0, s.logs.length - LOG_LINES);
}

// Resolves to "ok" (bundle served), "busy" (something else on the port) or "down".
function probe(mf) {
  return new Promise((resolve) => {
    const req = http.get(bundleUrl(mf), { timeout: 1500 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200 ? "ok" : "busy");
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve("down"));
  });
}

async function describe(mf) {
  const s = state.get(mf.id);
  const p = await probe(mf);
  let status = s.status;
  if (s.child) {
    if (p === "ok") status = s.status = "running";
  } else {
    // Not ours: report a server someone started by hand, or a port conflict.
    status = p === "ok" ? "external" : p === "busy" ? "port-busy" : s.status === "error" ? "error" : "stopped";
  }
  return {
    id: mf.id,
    label: mf.label,
    repo: mf.repo,
    repoExists: hasRepo(mf),
    depsInstalled: hasDeps(mf),
    port: mf.port,
    modules: mf.modules,
    url: bundleUrl(mf),
    status,
    managed: !!s.child,
    exitCode: s.exitCode ?? null,
  };
}

async function start(mf) {
  const s = state.get(mf.id);
  if (s.child) return;
  if (!hasRepo(mf)) throw new Error(`No package.json in ${repoPath(mf)} (check the checked-out branch)`);
  const p = await probe(mf);
  if (p === "ok") return; // already served (started outside the agent)
  if (p === "busy") throw new Error(`Port ${mf.port} is used by another process`);
  if (!hasDeps(mf)) throw new Error(`Dependencies not installed. Run: cd ${repoPath(mf)} && npm install`);

  s.logs = [];
  s.exitCode = null;
  s.status = "starting";
  // PORT in the environment wins over .env (dotenv never overrides existing vars),
  // which keeps every MF on its own port even where the .env files clash.
  const child = spawn("npm", ["start"], {
    cwd: repoPath(mf),
    env: {
      ...process.env,
      // Started from Chrome there is no nvm in PATH; make npm resolve to this node's npm.
      PATH: `${path.dirname(process.execPath)}:${process.env.PATH || "/usr/bin:/bin"}`,
      PORT: String(mf.port),
      BROWSER: "none",
      FORCE_COLOR: "0",
      // Polling watchers avoid inotify, for when "EMFILE: too many open files" hits.
      ...(config.watchPolling ? { CHOKIDAR_USEPOLLING: "true", WATCHPACK_POLLING: "true" } : {}),
    },
    detached: true, // own process group, so stop() can kill webpack and its children
    stdio: ["ignore", "pipe", "pipe"],
  });
  s.child = child;
  pushLog(s, `$ PORT=${mf.port} npm start   (in ${repoPath(mf)})`);
  child.stdout.on("data", (d) => pushLog(s, d));
  child.stderr.on("data", (d) => pushLog(s, d));
  child.on("exit", (code, signal) => {
    pushLog(s, `[process exited: ${signal || code}]`);
    if (s.logs.some((l) => l.includes("EMFILE"))) {
      pushLog(s, '[hint] Out of inotify watchers. Set "watchPolling": true in agent/mf.config.json, or raise the limit: sudo sysctl fs.inotify.max_user_instances=1024');
    }
    s.child = null;
    s.exitCode = code;
    s.status = s.stopping || code === 0 || signal ? "stopped" : "error";
    s.stopping = false;
  });
}

function killGroup(child, sig) {
  try {
    process.kill(-child.pid, sig);
  } catch {
    try {
      child.kill(sig);
    } catch {}
  }
}

function stop(mf) {
  const s = state.get(mf.id);
  if (!s.child) return false;
  const child = s.child;
  s.stopping = true;
  killGroup(child, "SIGTERM");
  // webpack sometimes ignores SIGTERM and keeps the port; force it after a few seconds.
  setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) killGroup(child, "SIGKILL");
  }, 4000).unref();
  return true;
}

const run = (cmd, args) =>
  new Promise((resolve) => execFile(cmd, args, { timeout: 3000 }, (err, stdout) => resolve(err && !stdout ? "" : stdout)));

// PIDs of processes listening on a TCP port (lsof, falling back to ss).
async function pidsOnPort(port) {
  let out = await run("lsof", ["-t", "-nP", `-iTCP:${port}`, "-sTCP:LISTEN"]);
  let pids = out.split(/\s+/).filter(Boolean).map(Number);
  if (!pids.length) {
    out = await run("ss", ["-ltnpH", `sport = :${port}`]);
    pids = [...out.matchAll(/pid=(\d+)/g)].map((m) => Number(m[1]));
  }
  return [...new Set(pids)].filter((p) => p && p !== process.pid);
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// Frees an MF's port whoever owns it: our own child, a server started by hand,
// or a leftover from an earlier agent. SIGTERM first, SIGKILL if still there.
async function freePort(mf) {
  const s = state.get(mf.id);
  stop(mf);
  const pids = await pidsOnPort(mf.port);
  if (!pids.length) {
    await waitForChildExit(s);
    return { killed: [] };
  }
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
  }
  for (let i = 0; i < 20 && pids.some(alive); i++) await new Promise((r) => setTimeout(r, 200));
  for (const pid of pids.filter(alive)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  const left = await pidsOnPort(mf.port);
  if (left.length) throw new Error(`Could not free port ${mf.port} (PID ${left.join(", ")} still listening; owned by another user?)`);
  await waitForChildExit(s);
  pushLog(s, `[freed port ${mf.port}: killed PID ${pids.join(", ")}]`);
  return { killed: pids };
}

// So the response to a stop already reports "stopped", not a stale "running".
async function waitForChildExit(s) {
  for (let i = 0; i < 30 && s.child; i++) await new Promise((r) => setTimeout(r, 200));
  if (!s.child) s.status = "stopped";
}

function stopAll() {
  for (const mf of config.mfs) stop(mf);
}

function send(res, code, body) {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin;
  if (origin && !/^(chrome|moz)-extension:\/\//.test(origin)) {
    return send(res, 403, { error: "Only the browser extension may call this agent" });
  }
  if (origin) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  }
  if (req.method === "OPTIONS") return send(res, 204, {});

  const url = new URL(req.url, "http://x");
  const parts = url.pathname.split("/").filter(Boolean); // ["mfs", id, action]
  try {
    if (req.method === "GET" && url.pathname === "/health") return send(res, 200, { ok: true });
    if (req.method === "GET" && url.pathname === "/mfs") {
      return send(res, 200, { stale: isStale(), mfs: await Promise.all(config.mfs.map(describe)) });
    }
    if (parts[0] === "mfs" && parts[1]) {
      const mf = findMf(parts[1]);
      if (!mf) return send(res, 404, { error: `Unknown MF ${parts[1]}` });
      const action = parts[2];
      if (req.method === "GET" && !action) return send(res, 200, await describe(mf));
      if (req.method === "GET" && action === "logs") return send(res, 200, { logs: state.get(mf.id).logs });
      if (req.method === "POST" && action === "start") {
        await start(mf);
        return send(res, 200, await describe(mf));
      }
      if (req.method === "POST" && action === "stop") {
        stop(mf);
        return send(res, 200, { ok: true });
      }
      if (req.method === "POST" && action === "free-port") {
        return send(res, 200, { ok: true, ...(await freePort(mf)) });
      }
    }
    if (req.method === "POST" && url.pathname === "/shutdown") {
      stopAll();
      send(res, 200, { ok: true });
      return setTimeout(() => process.exit(0), 300);
    }
    if (req.method === "POST" && url.pathname === "/stop-all") {
      stopAll();
      return send(res, 200, { ok: true });
    }
    send(res, 404, { error: "Not found" });
  } catch (err) {
    send(res, 400, { error: err.message });
  }
});

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.log(`Agent is already running on 127.0.0.1:${AGENT_PORT}. Nothing to do.`);
    process.exit(0);
  }
  throw err;
});

server.listen(AGENT_PORT, "127.0.0.1", () => {
  console.log(`MF override agent on http://127.0.0.1:${AGENT_PORT}`);
  console.log(`Repos root: ${config.reposRoot}`);
  for (const mf of config.mfs) console.log(`  ${mf.id.padEnd(24)} :${mf.port}  ${mf.repo}`);
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    stopAll();
    setTimeout(() => process.exit(0), 300);
  });
}
