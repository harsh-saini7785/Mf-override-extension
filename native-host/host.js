// Chrome native messaging host. Chrome runs this when the extension calls
// chrome.runtime.sendNativeMessage("com.mpokket.mf_agent", { cmd: "start" }).
// It starts the agent as a detached background process (so it outlives this host)
// and replies once the agent answers /health.

const fs = require("fs");
const path = require("path");
const http = require("http");
const { spawn } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const AGENT = path.join(ROOT, "agent", "server.js");
const LOG = path.join(ROOT, "agent", "agent.log");
const PORT = Number(process.env.MF_AGENT_PORT || 7979);

function reply(msg) {
  const body = Buffer.from(JSON.stringify(msg));
  const len = Buffer.alloc(4);
  len.writeUInt32LE(body.length, 0);
  process.stdout.write(Buffer.concat([len, body]), () => process.exit(0));
}

function healthy() {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port: PORT, path: "/health", timeout: 800 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(false));
  });
}

async function startAgent() {
  if (await healthy()) return { ok: true, already: true };
  const out = fs.openSync(LOG, "a");
  const child = spawn(process.execPath, [AGENT], {
    cwd: ROOT,
    detached: true, // new session: Chrome closing this host won't kill the agent
    stdio: ["ignore", out, out],
    env: { ...process.env, PATH: `${path.dirname(process.execPath)}:${process.env.PATH || "/usr/bin:/bin"}` },
  });
  child.unref();
  for (let i = 0; i < 25; i++) {
    await new Promise((r) => setTimeout(r, 200));
    if (await healthy()) return { ok: true, pid: child.pid };
  }
  return { ok: false, error: `Agent did not come up. See ${LOG}` };
}

let buf = Buffer.alloc(0);
process.stdin.on("data", async (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  if (buf.length < 4) return;
  const len = buf.readUInt32LE(0);
  if (buf.length < 4 + len) return;
  process.stdin.pause();
  let msg = {};
  try {
    msg = JSON.parse(buf.subarray(4, 4 + len).toString());
  } catch {}
  try {
    if (msg.cmd === "start") reply(await startAgent());
    else reply({ ok: false, error: `Unknown command ${msg.cmd}` });
  } catch (e) {
    reply({ ok: false, error: e.message });
  }
});
