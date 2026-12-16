importScripts("shared.js");

const START_TIMEOUT_MS = 5 * 60 * 1000;
const POLL_MS = 1500;

// Job state lives in session storage so the popup can show progress even if it was
// closed and reopened while webpack was compiling.
async function setJob(id, job) {
  const { jobs = {} } = await chrome.storage.session.get("jobs");
  if (job) jobs[id] = { ...job, at: Date.now() };
  else delete jobs[id];
  await chrome.storage.session.set({ jobs });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startAndOverride({ id, tabId }) {
  try {
    await setJob(id, { phase: "starting" });
    let mf = await agent(`/mfs/${id}/start`, "POST");
    const deadline = Date.now() + START_TIMEOUT_MS;
    while (mf.status !== "running" && mf.status !== "external") {
      if (mf.status === "error" || mf.status === "stopped") {
        throw new Error("Dev server exited. Open logs in the popup.");
      }
      if (Date.now() > deadline) throw new Error("Timed out waiting for the dev server");
      await sleep(POLL_MS); // each fetch keeps the service worker alive
      mf = await agent(`/mfs/${id}`);
    }
    await setJob(id, { phase: "overriding" });
    await setOverride(tabId, mf.modules, mf.url);
    await setJob(id, null);
  } catch (err) {
    await setJob(id, { phase: "error", error: err.message });
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === "startAndOverride") {
    startAndOverride(msg);
    sendResponse({ ok: true });
  }
  if (msg.type === "clearJob") {
    setJob(msg.id, null).then(() => sendResponse({ ok: true }));
    return true;
  }
});
