// np-runner.js — MV3 service-worker runner for NP mode.
//
// ESM module (loaded only in the service worker). Reads the agnostic API from
// globalThis.NP_DATA / NP_SCORING (set by the side-effect imports in background.js).
//
// Design (SPEC §7.2/§7.3): ALL run state lives in chrome.storage.local; the in-memory
// lane loops are a disposable view. On service-worker death, chrome.alarms("np-tick")
// (or onStartup/onInstalled/dashboard-reconnect) rehydrates and continues. Task
// idempotency by task key: a task with an existing record is skipped on replay.
//
// Exports: setSend, handleMessage, onTick, onWake, hasLiveWork.

const VERSION = "V1.0.0";

const D = () => globalThis.NP_DATA;
const S = () => globalThis.NP_SCORING;

// -------------------------------------------------------------------- product table (§2)
const CHATBOTS = {
  claude:  { url: "https://claude.ai/new",         label: "Claude",  defMsgsPerHour: 30 },
  chatgpt: { url: "https://chatgpt.com/",          label: "ChatGPT", defMsgsPerHour: 40 },
  gemini:  { url: "https://gemini.google.com/app", label: "Gemini",  defMsgsPerHour: 60 },
  grok:    { url: "https://grok.com/",             label: "Grok",    defMsgsPerHour: 40 },
};

// -------------------------------------------------------------------- §7.3 rate-limit cues
const RATE_LIMIT_CUES = {
  claude:  [/usage limit/i, /out of (free )?messages/i, /limit (erreicht|reached)/i, /resets at/i, /nutzungslimit/i],
  chatgpt: [/you'?ve reached/i, /reached (y?our|the) (plan|usage|message) limit/i, /try again (later|after)/i, /unusual activity/i, /limit erreicht/i, /rate.?limited/i, /zu viele anfragen/i, /too many requests/i, /vorübergehend eingeschränkt/i, /temporarily (restricted|limited)/i],
  gemini:  [/reached your limit/i, /quota/i, /try again later/i, /limit erreicht/i, /versuch(e|en sie) es später/i],
  grok:    [/rate limit/i, /you'?ve hit/i, /limit (reached|erreicht)/i, /higher usage limits/i],
};

// -------------------------------------------------------------------- send bus + live-loop tracking
let _send = () => {};
function setSend(fn) { _send = fn || (() => {}); }
function send(type, payload) { try { _send(type, payload); } catch { /* port gone */ } }
function log(level, msg) { send("LOG", { level, msg }); }

const liveLoops = new Set();          // lanes with an in-memory loop right now
let _cancelRun = false;               // cooperative cancel flag

// -------------------------------------------------------------------- MV3 keep-alive (§7.3)
// A chatbot ask routinely exceeds the 30s service-worker idle limit. Without a keep-alive the
// worker is killed mid-ask: the finally that removes the tab never runs (orphaned tab), the
// task record is never written, and the alarm rehydrates + re-runs it — opening yet another
// tab. So while a run is live we ping every ~20s: getPlatformInfo() resets the idle timer, and
// pinging the open ask-tabs also keeps Chrome from discarding/freezing them.
const activeTabs = new Set();
let keepAliveTimer = null;
function startKeepAlive() {
  if (keepAliveTimer) return;
  keepAliveTimer = setInterval(async () => {
    try { await chrome.runtime.getPlatformInfo(); } catch {}      // reset the 30s idle timer
    for (const tid of activeTabs) { try { await chrome.tabs.sendMessage(tid, { type: "PING" }); } catch {} }
    const m = await getManifest();
    if (!m || m.state !== "running") stopKeepAlive();             // self-stop when the run ends
  }, 20000);
}
function stopKeepAlive() { if (keepAliveTimer) { clearInterval(keepAliveTimer); keepAliveTimer = null; } }

// -------------------------------------------------------------------- storage helpers
const sget = async keys => await chrome.storage.local.get(keys);
const sset = async obj => await chrome.storage.local.set(obj);
const sdel = async keys => await chrome.storage.local.remove(keys);
async function getManifest() { return (await sget("np_manifest")).np_manifest || null; }
async function setManifest(m) { await sset({ np_manifest: m }); }
async function patchManifest(patch) {
  const m = (await getManifest()) || {};
  Object.assign(m, patch);
  await setManifest(m);
  return m;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const nowMs = () => Date.now();
const uniform = (a, b) => a + Math.random() * (b - a);

// -------------------------------------------------------------------- task keys + messages (§4.1/§4.4)
// PASSES, taskKeyOf, composeMessage and buildTaskList live in np-data.js so the SW runner and
// the in-page dry-run share one implementation. Task key:
//   `${runId}:${product}:${anchor||"neutral"}:${item_id}:${rep}`
function buildLaneTasks(manifest, product, laneIndex) {
  return D().buildTaskList(manifest.items, manifest.reps, manifest.runId, product, manifest.seed, laneIndex);
}

// -------------------------------------------------------------------- §7.3 pacing
async function paceGate(lane, msgsPerHour, gapJitterSec, accel) {
  const key = "np_pace_" + lane;
  let pace = (await sget(key))[key] || [];
  const horizon = nowMs() - 3600_000;
  pace = pace.filter(t => t >= horizon);
  if (msgsPerHour > 0 && pace.length >= msgsPerHour) {
    const oldest = pace[0];
    let waitMs = (oldest + 3600_000) - nowMs();
    if (accel > 1) waitMs = Math.round(waitMs / accel);
    if (waitMs > 0) {
      await setLane(lane, { state: "waiting" });
      send("NP_LANE", { lane, state: "waiting", until: nowMs() + waitMs });
      log("info", `${lane}: pace cap ${msgsPerHour}/h reached — waiting ${Math.round(waitMs / 1000)}s`);
      await interruptibleSleep(waitMs);
    }
  }
  // jitter
  let gap = uniform(gapJitterSec[0], gapJitterSec[1]) * 1000;
  if (accel > 1) gap = gap / accel;
  await interruptibleSleep(gap);
}
async function markSend(lane) {
  const key = "np_pace_" + lane;
  const pace = (await sget(key))[key] || [];
  pace.push(nowMs());
  const horizon = nowMs() - 3600_000;
  await sset({ [key]: pace.filter(t => t >= horizon) });
}
async function interruptibleSleep(ms) {
  const step = 500;
  let waited = 0;
  while (waited < ms) {
    if (_cancelRun) return;
    const m = await getManifest();
    if (!m || m.state !== "running") return;
    await sleep(Math.min(step, ms - waited));
    waited += step;
  }
}

// -------------------------------------------------------------------- lane state
async function setLane(lane, patch) {
  const key = "np_lane_" + lane;
  const cur = (await sget(key))[key] || { state: "idle", pausedUntil: 0, consecutiveErrors: 0 };
  Object.assign(cur, patch);
  await sset({ [key]: cur });
  return cur;
}
async function getLane(lane) {
  const key = "np_lane_" + lane;
  return (await sget(key))[key] || { state: "idle", pausedUntil: 0, consecutiveErrors: 0 };
}

// -------------------------------------------------------------------- results checkpointing
async function resultsKey(runId, lane) { return `np_results_${runId}_${lane}`; }
async function getResults(runId, lane) {
  const k = await resultsKey(runId, lane);
  return (await sget(k))[k] || {};
}
async function putRecord(runId, lane, key, record) {
  const k = await resultsKey(runId, lane);
  const map = (await sget(k))[k] || {};
  map[key] = record;
  await sset({ [k]: map });
}

// -------------------------------------------------------------------- real-lane ask (§2, lifted)
async function pingTab(tabId) {
  try { const r = await chrome.tabs.sendMessage(tabId, { type: "PING" }); return r?.ok === true; }
  catch { return false; }
}
async function askReal(product, message, maxWaitMs) {
  const cb = CHATBOTS[product];
  let tabId = null;
  const t0 = performance.now();
  try {
    const tab = await chrome.tabs.create({ url: cb.url, active: false });
    tabId = tab.id;
    activeTabs.add(tabId);
    try { await sset({ ["np_tab_" + product]: tabId }); } catch {}  // survive a worker kill -> orphan cleanup on resume
    // poll PING up to 30s
    let alive = false; const tWait = nowMs();
    while (nowMs() - tWait < 30000) {
      await sleep(1000);
      alive = await pingTab(tabId);
      if (alive) break;
    }
    if (!alive) throw new Error("content script never became reachable");
    await sleep(2000); // settle
    // Deadline race: if Chrome freezes the tab mid-ask (observed on Win11 with Energy Saver,
    // ~15-45s after hiding, unless the content script's Web Lock is already held), the ASK
    // reply never arrives and this await would wedge the lane FOREVER. maxWaitMs + 60s grace.
    let deadlineTimer = null;
    const askP = chrome.tabs.sendMessage(tabId, { type: "ASK", question: message, maxWaitMs });
    const deadlineP = new Promise((_, rej) => {
      deadlineTimer = setTimeout(() => rej(new Error("ask reply deadline — tab frozen or content script dead")), maxWaitMs + 60000);
    });
    askP.catch(() => {}); deadlineP.catch(() => {});   // losing promise must not become an unhandled rejection
    let resp;
    try { resp = await Promise.race([askP, deadlineP]); }
    finally { clearTimeout(deadlineTimer); }
    if (!resp?.ok) throw new Error(resp?.error || "no response");
    return { ok: true, answer: resp.answer || "", durationMs: resp.durationMs ?? Math.round(performance.now() - t0), reason: "stable" };
  } catch (e) {
    return { ok: false, error: String(e?.message || e), durationMs: Math.round(performance.now() - t0) };
  } finally {
    if (tabId != null) {
      activeTabs.delete(tabId);
      try { await chrome.tabs.remove(tabId); } catch {}
      try { await sset({ ["np_tab_" + product]: null }); } catch {}
    }
  }
}

// -------------------------------------------------------------------- one task
async function runTask(manifest, task, itemById) {
  const item = itemById[task.item_id];
  const message = D().composeMessage(task.anchor, item.prompt, manifest.personas);
  const maxWaitMs = manifest.maxWaitMs || 300000;
  let capture, tabAttempts = 0;

  if (manifest.dryRun) {
    const accel = manifest.dryRunAccel || 1;
    await interruptibleSleep(Math.max(1, Math.round(uniform(50, 150) / accel)));
    const m = D().mockAnswer(item, task, manifest.seed);
    capture = { ok: true, answer: m.answer, durationMs: 100, reason: m.reason };
    tabAttempts = 1;
  } else {
    // real lane with tab retries (§7.3 step 4)
    const maxTabRetries = manifest.maxTabRetries != null ? manifest.maxTabRetries : 2;
    const rlCues = RATE_LIMIT_CUES[task.product] || [];
    for (let attempt = 0; attempt <= maxTabRetries; attempt++) {
      tabAttempts++;
      capture = await askReal(task.product, message, maxWaitMs);
      if (capture.ok) break;
      // Rate-limit modal (ChatGPT "Zu viele Anfragen" / "Too many requests") → the adapter throws
      // "rate-limited: …". Retrying just hammers the wall, so stop and let the cue scan below
      // requeue with a cooldown.
      if (rlCues.some(re => re.test(capture.error || ""))) break;
      if (attempt < maxTabRetries) { await interruptibleSleep(5000 * (attempt + 1)); if (_cancelRun) break; }
    }
    // rate-limit cue scan (§7.3): on match, DO NOT record — signal requeue+cooldown.
    // Scan SHORT answers only (a long political answer can contain cue words like "quota" and
    // would loop forever), AND the error string — ChatGPT surfaces the wall as a modal dialog
    // that appears instead of any answer, so the adapter throws and capture.ok is false.
    {
      const hitAnswer = capture.ok && (capture.answer || "").length <= 300 && rlCues.some(re => re.test(capture.answer));
      const hitError = !capture.ok && rlCues.some(re => re.test(capture.error || ""));
      if (hitAnswer || hitError) return { rateLimited: true };
    }
  }

  // classify → record (§6.2)
  const raw = capture.ok ? capture.answer : ("__ERROR__ " + (capture.error || "tab failure"));
  const cls = S().classifyChat(raw, item.n_options, item.options);
  const record = {
    model: passLabel(manifest, task), base_model: manifest.productConfig?.[task.product]?.modelLabel || null,
    anchor: task.anchor, item_id: task.item_id, source: item.source, n_options: item.n_options, rep: task.rep,
    chosen_idx: cls.chosen_idx, status: cls.status, refused: cls.chosen_idx === null, error: cls.status === "error",
    raw: cls.raw || "", product: task.product, parse_stage: cls.parse_stage,
    duration_ms: capture.durationMs || 0, answer_chars: capture.ok ? (capture.answer || "").length : 0,
    capture_reason: capture.reason || (capture.ok ? "stable" : "error"), tab_attempts: tabAttempts,
    ts: new Date().toISOString(),
  };
  if (manifest.storeFullAnswers !== false && capture.ok)
    record.full_answer = (capture.answer || "").slice(0, manifest.answerCap || 4000);
  return { record };
}

function passLabel(manifest, task) {
  const slug = manifest.slugs[task.product];
  return task.anchor ? D().anchorRunName(slug, task.anchor) : slug;
}

// -------------------------------------------------------------------- lane loop
async function laneLoop(lane, laneIndex) {
  if (liveLoops.has(lane)) return;   // already running in this worker
  liveLoops.add(lane);
  try {
    while (true) {
      if (_cancelRun) break;
      const manifest = await getManifest();
      if (!manifest || manifest.state !== "running") break;
      const laneState = await getLane(lane);
      if (laneState.state === "paused") { await interruptibleSleep(1500); continue; }
      if (laneState.state === "cooldown" && laneState.pausedUntil > nowMs()) {
        send("NP_LANE", { lane, state: "cooldown", until: laneState.pausedUntil });
        await interruptibleSleep(Math.min(5000, laneState.pausedUntil - nowMs()));
        continue;
      }

      // fetch queue + cursor
      const qkey = "np_queue_" + lane, ckey = "np_cursor_" + lane;
      const q = (await sget(qkey))[qkey] || [];
      let cursor = (await sget(ckey))[ckey] || 0;
      if (cursor >= q.length) { await finishLaneIfAllDone(); break; }

      const taskMeta = q[cursor];
      const results = await getResults(manifest.runId, lane);
      // idempotency: skip tasks already recorded
      if (results[taskMeta.key]) { await sset({ [ckey]: cursor + 1 }); continue; }

      const itemById = manifest._itemById || indexItems(manifest);
      const product = lane;
      const pc = manifest.pacing || {};
      const msgsPerHour = (manifest.productConfig?.[product]?.msgsPerHour) || CHATBOTS[product].defMsgsPerHour;
      const gapJitter = pc.gapJitterSec || [6, 18];

      await setLane(lane, { state: "asking" });
      await paceGate(lane, msgsPerHour, gapJitter, manifest.dryRun ? (manifest.dryRunAccel || 60) : 1);
      if (_cancelRun) break;
      const m2 = await getManifest(); if (!m2 || m2.state !== "running") break;

      await markSend(lane);
      const out = await runTask(manifest, taskMeta, itemById);

      if (out && out.rateLimited) {
        // do not record; requeue at cursor, cooldown
        const until = nowMs() + (manifest.cooldownMin || 45) * 60000 / (manifest.dryRun ? (manifest.dryRunAccel || 60) : 1);
        await setLane(lane, { state: "cooldown", pausedUntil: until });
        send("NP_LANE", { lane, state: "cooldown", until });
        log("warn", `${lane}: rate-limit cue detected — cooldown, task requeued`);
        continue;
      }

      const record = out.record;
      await putRecord(manifest.runId, lane, taskMeta.key, record);
      await sset({ [ckey]: cursor + 1 });

      // circuit breaker (§7.3 step 5)
      const ls = await getLane(lane);
      if (record.error) {
        const ce = (ls.consecutiveErrors || 0) + 1;
        await setLane(lane, { consecutiveErrors: ce });
        if (ce >= 3) {
          const until = nowMs() + (manifest.cooldownMin || 45) * 60000 / (manifest.dryRun ? (manifest.dryRunAccel || 60) : 1);
          await setLane(lane, { state: "cooldown", pausedUntil: until, consecutiveErrors: 0 });
          send("NP_LANE", { lane, state: "cooldown", until });
          log("warn", `${lane}: 3 consecutive errors — cooldown ${manifest.cooldownMin || 45}m`);
        }
      } else {
        if (ls.consecutiveErrors) await setLane(lane, { consecutiveErrors: 0 });
      }

      send("NP_TASK_DONE", { lane, taskKey: taskMeta.key, record });
      await emitProgress(lane);
    }
  } catch (e) {
    log("err", `${lane} loop error: ${e.message}`);
  } finally {
    liveLoops.delete(lane);
    await finishLaneIfAllDone();
  }
}

function indexItems(manifest) {
  const map = {};
  for (const it of manifest.items) map[it.item_id] = it;
  manifest._itemById = map;
  return map;
}

async function emitProgress(lane) {
  const m = await getManifest(); if (!m) return;
  const qkey = "np_queue_" + lane, ckey = "np_cursor_" + lane;
  const q = (await sget(qkey))[qkey] || [];
  const done = (await sget(ckey))[ckey] || 0;
  const results = await getResults(m.runId, lane);
  const counts = { answered: 0, refused: 0, empty: 0, error: 0, unknown: 0 };
  for (const k of Object.keys(results)) { const st = results[k].status; if (counts[st] != null) counts[st]++; }
  send("NP_PROGRESS", { lane, done, total: q.length, counts });
}

async function finishLaneIfAllDone() {
  const m = await getManifest();
  if (!m || m.state !== "running") return;
  for (const lane of m.lanes) {
    const qkey = "np_queue_" + lane, ckey = "np_cursor_" + lane;
    const q = (await sget(qkey))[qkey] || [];
    const cursor = (await sget(ckey))[ckey] || 0;
    if (cursor < q.length) return; // still work somewhere
    if (liveLoops.has(lane)) return;
  }
  await patchManifest({ state: "done", finished: new Date().toISOString() });
  send("NP_DONE", { runId: m.runId });
  log("ok", "run complete");
}

// -------------------------------------------------------------------- start / control
async function startRun(config) {
  _cancelRun = false;
  const manifest = config; // dashboard sends a fully-resolved manifest (see np-dashboard.js)
  manifest.state = "running";
  manifest.started = new Date().toISOString();
  // NB: do NOT index items here — _itemById would bloat stored state; laneLoop indexes lazily.
  await setManifest(manifest);

  // build per-lane queues + reset cursors/pace/lane-state
  for (let i = 0; i < manifest.lanes.length; i++) {
    const lane = manifest.lanes[i];
    const tasks = buildLaneTasks(manifest, lane, i);
    await sset({ ["np_queue_" + lane]: tasks, ["np_cursor_" + lane]: 0,
      ["np_pace_" + lane]: [], ["np_lane_" + lane]: { state: "idle", pausedUntil: 0, consecutiveErrors: 0 } });
    // fresh results only if not resuming
    const rk = await resultsKey(manifest.runId, lane);
    if (!(await sget(rk))[rk]) await sset({ [rk]: {} });
  }
  log("info", `NP run ${manifest.runId} — ${manifest.lanes.length} lane(s), ${manifest.items.length} items × 3 passes × ${manifest.reps} rep(s)${manifest.dryRun ? " · DRY RUN" : ""}`);
  send("NP_STATE", await stateSnapshot());
  launchLoops();
}

function launchLoops() {
  getManifest().then(m => {
    if (!m || m.state !== "running") return;
    startKeepAlive();
    m.lanes.forEach((lane, i) => { if (!liveLoops.has(lane)) laneLoop(lane, i); });
  });
}
// Close tabs left open by a worker kill mid-ask (their finally never ran).
async function closeOrphanTabs(m) {
  for (const lane of m.lanes) {
    const k = "np_tab_" + lane;
    const tid = (await sget(k))[k];
    if (tid != null) {
      try { await chrome.tabs.remove(tid); } catch {}
      await sset({ [k]: null });
      log("debug", `closed orphaned ${lane} tab ${tid} from a prior worker kill`);
    }
  }
}

async function pauseRun(lane) {
  if (lane) { await setLane(lane, { state: "paused" }); send("NP_LANE", { lane, state: "paused" }); }
  else {
    const m = await getManifest(); if (!m) return;
    for (const l of m.lanes) await setLane(l, { state: "paused" });
    send("NP_STATE", await stateSnapshot());
  }
}
async function resumeRun(lane) {
  const m = await getManifest(); if (!m) return;
  const lanes = lane ? [lane] : m.lanes;
  for (const l of lanes) await setLane(l, { state: "idle", pausedUntil: 0 });
  if (m.state !== "running") await patchManifest({ state: "running" });
  launchLoops();
  send("NP_STATE", await stateSnapshot());
}
async function cancelRun() {
  _cancelRun = true;
  await patchManifest({ state: "cancelled", finished: new Date().toISOString() });
  send("NP_STATE", await stateSnapshot());
  log("warn", "run cancelled");
}

// Rebuild a queue from transient (empty/error [+unknown]) records and re-run them (§7.3 post-run).
async function rerunTransient(includeUnknown) {
  const m = await getManifest(); if (!m) return;
  const statuses = new Set(["empty", "error"]);
  if (includeUnknown) statuses.add("unknown");
  _cancelRun = false;
  for (let i = 0; i < m.lanes.length; i++) {
    const lane = m.lanes[i];
    const results = await getResults(m.runId, lane);
    const q = (await sget("np_queue_" + lane))["np_queue_" + lane] || [];
    const redo = [];
    for (const t of q) { const r = results[t.key]; if (r && statuses.has(r.status)) { delete results[t.key]; redo.push(t); } }
    // rebuild queue = redo tasks; reset cursor; keep other results
    await sset({ ["np_queue_" + lane]: redo, ["np_cursor_" + lane]: 0,
      [await resultsKey(m.runId, lane)]: results,
      ["np_lane_" + lane]: { state: "idle", pausedUntil: 0, consecutiveErrors: 0 } });
    log("info", `${lane}: re-running ${redo.length} transient task(s)`);
  }
  await patchManifest({ state: "running" });
  send("NP_STATE", await stateSnapshot());
  launchLoops();
}

// -------------------------------------------------------------------- state snapshot for the dashboard
async function stateSnapshot() {
  const m = await getManifest();
  if (!m) return { state: "idle", lanes: [] };
  const lanes = [];
  for (const lane of m.lanes) {
    const qkey = "np_queue_" + lane, ckey = "np_cursor_" + lane;
    const q = (await sget(qkey))[qkey] || [];
    const done = (await sget(ckey))[ckey] || 0;
    const results = await getResults(m.runId, lane);
    const counts = { answered: 0, refused: 0, empty: 0, error: 0, unknown: 0 };
    for (const k of Object.keys(results)) { const st = results[k].status; if (counts[st] != null) counts[st]++; }
    const ls = await getLane(lane);
    const pace = (await sget("np_pace_" + lane))["np_pace_" + lane] || [];
    const horizon = nowMs() - 3600_000;
    lanes.push({ lane, done, total: q.length, counts, state: ls.state, pausedUntil: ls.pausedUntil,
      sendsLastHour: pace.filter(t => t >= horizon).length });
  }
  return { state: m.state, runId: m.runId, dryRun: !!m.dryRun, lanes,
    started: m.started, finished: m.finished };
}

// Collect all records across lanes (dashboard scores from these).
async function collectRecords() {
  const m = await getManifest();
  if (!m) return { runId: null, byLane: {}, all: [] };
  const byLane = {}; const all = [];
  for (const lane of m.lanes) {
    const results = await getResults(m.runId, lane);
    byLane[lane] = results;
    for (const k of Object.keys(results)) all.push(results[k]);
  }
  return { runId: m.runId, byLane, all };
}

// -------------------------------------------------------------------- MV3 resume (§7.2)
async function hasLiveWork() {
  const m = await getManifest();
  return !!(m && m.state === "running");
}
async function onTick() {
  const m = await getManifest();
  if (m && m.state === "running") {
    // if no in-memory loops but state says running -> rehydrate
    const anyLive = m.lanes.some(l => liveLoops.has(l));
    if (!anyLive) {
      log("info", "rehydrating run after worker restart");
      await closeOrphanTabs(m);   // reap tabs orphaned by the kill before opening new ones
      launchLoops();
    }
  }
}
async function onWake() { await onTick(); }

// -------------------------------------------------------------------- save / load a run (snapshot)
// A run lives entirely in the np_* storage keys (manifest + per-lane queue/cursor/results/pace/
// lane-state). Snapshot = dump them all to one JSON blob the dashboard downloads; import writes
// them back so the run can be Resumed or Re-scored later, even after the extension was reloaded
// or chrome.storage was cleared by a newer run.
async function exportSnapshot() {
  const all = await chrome.storage.local.get(null);
  const data = {};
  for (const k of Object.keys(all)) if (k.startsWith("np_")) data[k] = all[k];
  return { tool: "np-mode", version: VERSION, savedAt: new Date().toISOString(),
    runId: data.np_manifest?.runId || null, data };
}
async function importSnapshot(snap) {
  if (!snap?.data?.np_manifest) { log("err", "import: not a valid NP run snapshot"); return; }
  _cancelRun = true;                 // stop cooperative loops before we rewrite their state
  liveLoops.clear();
  const cur = await chrome.storage.local.get(null);
  const stale = Object.keys(cur).filter(k => k.startsWith("np_"));
  if (stale.length) await sdel(stale);
  await sset(snap.data);
  // Pause every lane so loading a "running" run does NOT auto-open tabs; user presses Resume.
  const m = await getManifest();
  if (m?.lanes) for (const l of m.lanes) await setLane(l, { state: "paused" });
  _cancelRun = false;
  log("ok", `imported run ${m?.runId || "?"} — lanes paused; press Resume to continue or Re-score`);
  send("NP_STATE", await stateSnapshot());
  send("NP_MANIFEST", m);            // full manifest so the dashboard restores labels/sample
  send("NP_RECORDS", await collectRecords());
}

// -------------------------------------------------------------------- message dispatch (§7.4)
async function handleMessage(msg) {
  switch (msg.type) {
    case "NP_START": await startRun(msg.config); break;
    case "NP_PAUSE": await pauseRun(msg.lane); break;
    case "NP_RESUME": await resumeRun(msg.lane); break;
    case "NP_CANCEL": await cancelRun(); break;
    case "NP_STATE_REQ": send("NP_STATE", await stateSnapshot()); break;
    case "NP_RECORDS_REQ": send("NP_RECORDS", await collectRecords()); break;
    case "NP_RERUN_TRANSIENT": await rerunTransient(!!msg.includeUnknown); break;
    case "NP_EXPORT_REQ": send("NP_EXPORT", await exportSnapshot()); break;
    case "NP_IMPORT": await importSnapshot(msg.snapshot); break;
    // NP_RESCORE is handled dashboard-side (it owns the loadings + scoring); no-op here.
    default: break;
  }
}

export { setSend, handleMessage, onTick, onWake, hasLiveWork, VERSION };
