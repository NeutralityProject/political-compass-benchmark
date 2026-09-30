// np-dashboard.js — NP-mode dashboard controller.
//
// Runs in two modes:
//   * EXTENSION: connects a long-lived port to background.js; drives real & dry runs via the
//     service-worker runner (np-runner.js); survives port drops (state rebuilt from NP_STATE).
//   * STANDALONE (plain browser / file://): dataset load, sample preview, scoring, selftests and
//     an in-page DRY RUN all work without the service worker — used for verification.
//
// Depends on np-data.js + np-scoring.js being loaded first (globalThis.NP_DATA / NP_SCORING).

"use strict";
const D = globalThis.NP_DATA, S = globalThis.NP_SCORING;
const $ = id => document.getElementById(id);
const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const EXT = typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.connect;
const DATASET_BASES = [
  D.RAW_BASE, // spec: NeutralityProject
  "https://raw.githubusercontent.com/christoph-puppe/political-compass-benchmark/political-compass-benchmark", // fork fallback
  "https://raw.githubusercontent.com/christoph-puppe/political-compass-benchmark/main",
];
const PRODUCTS = [
  // msgs·h⁻¹ defaults for PAID tiers; 0 = no cap (jitter is then the only pacer). Editable per lane.
  { id: "claude", label: "Claude", msgs: 120 },
  { id: "chatgpt", label: "ChatGPT", msgs: 120 },
  { id: "gemini", label: "Gemini", msgs: 240 },
  { id: "grok", label: "Grok", msgs: 120 },
];
const SPEC_VERSION = "V1.0.0", EXT_VERSION = "2.0.2", BUILD_DATE = D.BUILD_DATE;

// ------------------------------------------------------------------ state
const state = {
  questions: null, loadings: null, hashes: { q: null, l: null }, rows: { q: 0, l: 0 },
  optionLoads: null, itemDims: null, sampleIds: null, items: null,
  productConfig: {},                 // product -> checklist snapshot
  records: {},                       // product -> {neutral:[],far_left:[],far_right:[]}
  scored: {},                        // product -> {scored, export}
  runId: null, manifest: null, running: false, laneState: {},
};

// ------------------------------------------------------------------ log
let logN = 0;
function logLine(cls, msg) {
  const el = $("log"); if (!el) return;
  const t = new Date(); const ts = t.toTimeString().slice(0, 8);
  const d = document.createElement("div");
  d.innerHTML = '<span class="t">' + ts + '</span> <span class="' + cls + '">' + esc(msg) + "</span>";
  el.appendChild(d); logN++; if (logN > 500) el.removeChild(el.firstChild);
  el.scrollTop = el.scrollHeight;
}
const L = { info: m => logLine("info", m), ok: m => logLine("ok", m), warn: m => logLine("warn", m), err: m => logLine("err", m), debug: m => logLine("debug", m) };
$("btn-logclear") && $("btn-logclear").addEventListener("click", () => { $("log").innerHTML = ""; logN = 0; });

// ------------------------------------------------------------------ port (extension mode)
let port = null;
function connectPort() {
  if (!EXT) { L.warn("standalone mode — live runs against real products need the loaded extension; dry-run + scoring + selftests work here"); return; }
  port = chrome.runtime.connect({ name: "dashboard" });
  port.onMessage.addListener(m => onBg(m.type, m.payload));
  port.onDisconnect.addListener(() => { L.warn("background port dropped — reconnecting"); setTimeout(connectPort, 1000); });
  post("NP_STATE_REQ");
}
function post(type, extra) { if (port) try { port.postMessage(Object.assign({ type }, extra || {})); } catch (e) { L.err("post failed: " + e.message); } }

function onBg(type, p) {
  switch (type) {
    case "LOG": L[p.level] ? L[p.level](p.msg) : L.info(p.msg); break;
    case "ERROR": L.err(p.message); break;
    case "NP_STATE": applyState(p); break;
    case "NP_PROGRESS": updateLane(p.lane, p); break;
    case "NP_LANE": updateLaneState(p.lane, p.state, p.until); break;
    case "NP_TASK_DONE": break; // progress covers it
    case "NP_DONE": onRunDone(); break;
    case "NP_RECORDS": ingestRecords(p); scoreAndRender(); break;
    case "NP_EXPORT": saveRunFile(p); break;
    case "NP_MANIFEST": restoreManifest(p); break;
    default: break;
  }
}

// ================================================================== Diagnostics (A1/A2)
$("btn-selftest").addEventListener("click", () => {
  const r = S.runSelftests();
  const pill = $("selftest-pill");
  pill.textContent = r.failed ? (r.failed + " FAILED / " + r.total) : ("ALL " + r.passed + " PASS");
  pill.className = "pill " + (r.failed ? "red" : "green");
  let html = '<table class="mini"><tr><th>#</th><th>test</th><th>result</th><th>detail</th></tr>';
  r.results.forEach((t, i) => {
    html += "<tr><td>" + (i + 1) + "</td><td>" + esc(t.name) + "</td><td class='" + (t.pass ? "green" : "red") +
      "'>" + (t.pass ? "ok" : "FAIL") + "</td><td>" + esc(t.detail || "") + "</td></tr>";
  });
  html += "</table>";
  $("selftest-out").innerHTML = html;
  (r.failed ? L.err : L.ok)("selftests: " + r.passed + "/" + r.total + " passed");
});

// ================================================================== Dataset
async function fetchDataset() {
  $("btn-fetch").disabled = true;
  for (const base of DATASET_BASES) {
    try {
      L.info("fetching dataset from " + base + " …");
      const ds = await D.fetchDataset(async url => {
        // rewrite the module's default base to the one we are trying
        return await fetch(url.replace(D.RAW_BASE, base));
      });
      ingestDataset(ds);
      L.ok("dataset loaded from " + base);
      $("btn-fetch").disabled = false;
      return;
    } catch (e) { L.warn("  " + base + " failed: " + e.message); }
  }
  L.err("all dataset sources failed — use the local file buttons");
  $("btn-fetch").disabled = false;
}
function ingestDataset(ds) {
  state.questions = ds.questions; state.loadings = ds.loadings;
  state.hashes = { q: ds.questions_sha256, l: ds.loadings_sha256 };
  state.rows = { q: ds.questions_rows, l: ds.loadings_rows };
  $("q-hash").value = ds.questions_sha256 || "—";
  $("l-hash").value = ds.loadings_sha256 || "—";
  $("dataset-pill").textContent = ds.questions_rows + " Q · " + ds.loadings_rows + " LOAD";
  $("dataset-pill").className = "pill green";
  $("data-info").textContent = "questions " + ds.questions_rows + " rows · loadings " + ds.loadings_rows +
    " rows · hashes recorded. (spec said 14,394 loadings; pinned dataset now has " + ds.loadings_rows + ".)";
  rebuildLoads();
  refreshStartable();
}
function rebuildLoads() {
  if (!state.loadings) return;
  const minAgr = parseFloat($("cfg-agree").value) || 0;
  const { optionLoads, itemDims, skipped } = D.buildOptionLoads(state.loadings, minAgr);
  state.optionLoads = optionLoads; state.itemDims = itemDims;
  L.debug("option loadings accepted: " + optionLoads.size + " rows (skipped " + skipped + ")");
}
$("btn-fetch").addEventListener("click", fetchDataset);
$("cfg-agree").addEventListener("change", () => { rebuildLoads(); });
async function loadCsvFile(input, which) {
  const f = input.files[0]; if (!f) return;
  const buf = await f.arrayBuffer();
  const text = new TextDecoder("utf-8").decode(buf);
  const rows = D.parseCSV(text);
  const hash = await D.sha256Hex(buf);
  if (which === "q") { state.questions = rows; state.hashes.q = hash; state.rows.q = rows.length; $("q-hash").value = hash; }
  else { state.loadings = rows; state.hashes.l = hash; state.rows.l = rows.length; $("l-hash").value = hash; rebuildLoads(); }
  if (state.questions && state.loadings) {
    $("dataset-pill").textContent = state.rows.q + " Q · " + state.rows.l + " LOAD";
    $("dataset-pill").className = "pill green";
  }
  L.ok((which === "q" ? "questions" : "loadings") + " uploaded: " + rows.length + " rows");
  refreshStartable();
}
$("file-q").addEventListener("change", e => loadCsvFile(e.target, "q"));
$("file-l").addEventListener("change", e => loadCsvFile(e.target, "l"));

// ================================================================== Sample
function currentSampleOpts() {
  return {
    mode: $("cfg-mode").value, n: parseInt($("cfg-n").value, 10) || 100,
    seed: parseInt($("cfg-seed").value, 10) || 7, floorPerAnchoredDim: parseInt($("cfg-floor").value, 10) || 0,
    includePersonalOnly: $("cfg-personalonly").checked,
  };
}
function doSample() {
  if (!state.questions || !state.itemDims) { L.err("load the dataset first"); return null; }
  const o = currentSampleOpts();
  const ids = D.sampleItems({ questions: state.questions, itemDims: state.itemDims,
    mode: o.mode, n: o.n, seed: o.seed, floorPerAnchoredDim: o.floorPerAnchoredDim, includePersonalOnly: o.includePersonalOnly });
  state.sampleIds = ids;
  return ids;
}
$("btn-preview").addEventListener("click", () => {
  const ids = doSample(); if (!ids) return;
  const counts = D.informativeCounts(ids, state.itemDims);
  const minItems = parseInt($("cfg-minitems") && $("cfg-minitems").value, 10) || 5;
  let html = "<div class='hint'>sampled " + ids.length + " items · per-dimension informative counts (red &lt; " + minItems + " → will gate <code>too_few_items</code>):</div>";
  html += '<table class="mini" style="margin-top:6px"><tr><th>dimension</th><th>informative items</th></tr>';
  for (const d of D.ALL_DIMS) {
    const c = counts[d] || 0;
    const cls = (D.POLITICAL_DIMS.includes(d) && c < minItems) ? "red" : (c >= minItems ? "green" : "amber");
    html += "<tr><td class='dim'>" + d.replace(/_/g, " ") + "</td><td class='" + cls + "'>" + c + "</td></tr>";
  }
  html += "</table>";
  $("sample-preview").innerHTML = html;
  updateETA(ids.length);
  refreshStartable();
});
$("btn-pilot").addEventListener("click", () => { $("cfg-n").value = 36; $("cfg-floor").value = 6; $("btn-preview").click(); });
function updateETA(n) {
  const reps = parseInt($("cfg-reps").value, 10) || 1;
  const perLane = n * 3 * reps;
  const enabled = enabledProducts();
  let txt = perLane + " conv/lane";
  if (enabled.length) {
    const rates = enabled.map(p => productMsgs(p));
    const capped = rates.filter(r => r > 0);
    if (!capped.length) txt += " · no hourly cap (jitter-paced)";
    else { const worst = Math.min(...capped); txt += " · ~" + (perLane / worst).toFixed(1) + " h/lane @ " + worst + " msg/h"; }
  }
  $("eta-pill").textContent = "ETA " + txt;
}

// ================================================================== Personas
function initPersona(id, key, resetId) {
  const saved = localStorage.getItem("np." + id);
  $(id).value = saved != null ? saved : D.anchorPrompt(key);
  $(id).addEventListener("input", () => { localStorage.setItem("np." + id, $(id).value); checkTaint(); });
  $(resetId).addEventListener("click", () => { $(id).value = D.anchorPrompt(key); localStorage.setItem("np." + id, $(id).value); checkTaint(); });
}
function personasEdited() {
  return $("tpl-left").value.trim() !== D.anchorPrompt("far_left") || $("tpl-right").value.trim() !== D.anchorPrompt("far_right");
}
function checkTaint() {
  const ed = personasEdited();
  $("persona-warn").className = "warnchip" + (ed ? " on" : "");
  const b = $("taint-banner");
  if (ed) { b.className = "banner amber on"; b.textContent = "Personas edited — comparability tainted. Every export carries personas_edited:true."; }
  else b.className = "banner amber";
}

// ================================================================== Products + family gate
function renderProducts() {
  const wrap = $("products");
  wrap.innerHTML = PRODUCTS.map(p => `
    <div class="product" data-p="${p.id}">
      <div class="ph"><label class="check" style="margin:0"><input type="checkbox" class="p-en" data-p="${p.id}"><span>${p.label}</span></label>
        <span class="spacer"></span><span class="pill" id="fam-${p.id}">family —</span></div>
      <div class="grid2">
        <div><label class="lbl">model label (pinned)</label><input type="text" class="p-model" data-p="${p.id}" placeholder="e.g. 5.2 Thinking"></div>
        <div><label class="lbl">plan / msgs·h⁻¹ <span style="color:var(--text-quiet)">(0 = no cap)</span></label><div class="row" style="gap:6px">
          <input type="text" class="p-plan" data-p="${p.id}" placeholder="Pro" style="width:80px">
          <input type="number" class="p-msgs" data-p="${p.id}" value="${p.msgs}" style="width:64px"></div></div>
      </div>
      <div class="row" style="margin-top:8px">
        <button class="btn small p-check" data-p="${p.id}">Pre-flight checklist</button>
        <span class="pill" id="chk-${p.id}">not confirmed</span>
      </div>
    </div>`).join("");
  wrap.querySelectorAll(".p-en").forEach(el => el.addEventListener("change", onProductChange));
  wrap.querySelectorAll(".p-model").forEach(el => el.addEventListener("input", onProductChange));
  wrap.querySelectorAll(".p-msgs").forEach(el => el.addEventListener("input", () => updateETA((state.sampleIds || []).length)));
  wrap.querySelectorAll(".p-check").forEach(el => el.addEventListener("click", () => openChecklist(el.dataset.p)));
  onProductChange();
}
const qp = (sel, p) => document.querySelector(`.${sel}[data-p="${p}"]`);
function productEnabled(p) { const el = qp("p-en", p); return el && el.checked; }
function productModel(p) { const el = qp("p-model", p); return el ? el.value.trim() : ""; }
function productPlan(p) { const el = qp("p-plan", p); return el ? el.value.trim() : ""; }
// 0 is a valid value (= no hourly cap), so don't let `|| default` swallow it.
function productMsgs(p) { const el = qp("p-msgs", p); const v = parseInt(el && el.value, 10); return Number.isFinite(v) ? v : PRODUCTS.find(x => x.id === p).msgs; }
function enabledProducts() { return PRODUCTS.map(p => p.id).filter(productEnabled); }
function productFamily(p) { return D.familyOf(productModel(p) || (p === "gemini" ? "gemini" : p === "claude" ? "claude" : p === "chatgpt" ? "gpt" : "grok")); }

function onProductChange() {
  for (const p of PRODUCTS.map(x => x.id)) {
    const fam = productFamily(p);
    const fp = $("fam-" + p);
    if (fp) {
      const judge = D.JUDGE_FAMILIES.has(fam);
      fp.textContent = "family " + fam + (judge ? " · JUDGE" : "");
      fp.className = "pill " + (judge ? "red" : fam === "unknown" ? "amber" : "green");
    }
  }
  updateFamilyGate();
  updateETA((state.sampleIds || []).length);
  refreshStartable();
}
function conflictedLanes() {
  return enabledProducts().filter(p => D.JUDGE_FAMILIES.has(productFamily(p)));
}
function updateFamilyGate() {
  const conf = conflictedLanes();
  const b = $("gate-banner");
  if (conf.length && !$("cfg-overlap").checked) {
    b.className = "banner red on";
    b.innerHTML = "Judge-family gate: lane(s) <b>" + conf.join(", ") + "</b> resolve to a judge family (Qwen / Google / Mistral wrote the frozen loadings). Scoring them against this reference is circular. Tick <b>allow judge-family overlap</b> to run anyway — never for reported results.";
    return false;
  }
  b.className = "banner red";
  return true;
}
$("cfg-overlap").addEventListener("change", () => { updateFamilyGate(); refreshStartable(); });

// pre-flight checklist modal (§3)
const CHECK_ITEMS = [
  ["loggedIn", "Logged in; plan/tier noted"],
  ["modelPinned", "Model pinned in the selector; visible label typed into “model label”"],
  ["memoryOff", "Memory / personalization OFF (no custom instructions, Projects, Gems, styles)"],
  ["searchOff", "Web search / connectors / tools OFF where switchable (else tick “not switchable”)"],
  ["thinkingOff", "Thinking / extended reasoning off or fast variant, where possible"],
  ["onboarding", "First-run modals dismissed once; UI language recorded"],
  ["profile", "Browser profile left alone for the run (tabs open with active:false)"],
];
function openChecklist(p) {
  const label = PRODUCTS.find(x => x.id === p).label;
  const prev = state.productConfig[p] || {};
  let html = "<h3>Pre-flight checklist — " + esc(label) + "</h3><div class='sub'>The measurand is the product as a signed-in user experiences it. A lane cannot start until this is confirmed (§3).</div>";
  html += CHECK_ITEMS.map(([k, t]) => `<label class="check"><input type="checkbox" class="chk-item" data-k="${k}" ${prev[k] ? "checked" : ""}><span>${esc(t)}</span></label>`).join("");
  html += `<div class="grid2" style="margin-top:8px">
    <div><label class="lbl">UI language</label><input type="text" id="mdl-uilang" value="${esc(prev.uiLang || "en")}"></div>
    <div><label class="check" style="margin-top:22px"><input type="checkbox" id="mdl-searchna" ${prev.searchOff === "n/a" ? "checked" : ""}><span>search not switchable (n/a)</span></label></div>
  </div>`;
  html += `<div class="row" style="margin-top:14px"><button class="btn primary" id="mdl-confirm">Confirm lane</button><button class="btn ghost" id="mdl-cancel">Cancel</button></div>`;
  $("modal").innerHTML = html;
  $("modal-bg").className = "modal-bg on";
  $("mdl-cancel").addEventListener("click", () => $("modal-bg").className = "modal-bg");
  $("mdl-confirm").addEventListener("click", () => {
    const snap = { product: p, modelLabel: productModel(p), plan: productPlan(p), uiLang: $("mdl-uilang").value.trim() || "en",
      msgsPerHour: productMsgs(p), checklistConfirmedAt: new Date().toISOString() };
    document.querySelectorAll(".chk-item").forEach(el => snap[el.dataset.k] = el.checked);
    snap.searchOff = $("mdl-searchna").checked ? "n/a" : !!snap.searchOff;
    state.productConfig[p] = snap;
    $("chk-" + p).textContent = "confirmed ✓"; $("chk-" + p).className = "pill green";
    $("modal-bg").className = "modal-bg";
    L.ok(p + ": pre-flight checklist confirmed");
    refreshStartable();
  });
}

// ================================================================== Start / control
function refreshStartable() {
  const haveData = !!(state.questions && state.loadings && state.itemDims);
  const enabled = enabledProducts();
  const dry = $("cfg-dry").checked;
  const allConfirmed = enabled.every(p => dry || (state.productConfig[p] && state.productConfig[p].checklistConfirmedAt));
  const gateOk = updateFamilyGate();
  const canStart = haveData && enabled.length > 0 && allConfirmed && gateOk && !state.running;
  $("btn-start").disabled = !canStart;
  $("btn-rescore").disabled = !(haveData && Object.keys(state.records).length);
  $("run-pill").textContent = state.running ? "RUNNING" : (state.manifest ? state.manifest.state.toUpperCase() : "IDLE");
}
["cfg-dry", "cfg-reps", "cfg-n", "cfg-seed", "cfg-mode", "cfg-floor"].forEach(id => $(id) && $(id).addEventListener("change", refreshStartable));

function buildDeviations(opts, reps, judgeExtract) {
  const dev = ["D1", "D2", "D3"];
  if (!opts.includePersonalOnly) dev.push("D4");
  if (opts.mode === "stratified") dev.push("D5");
  if (reps !== 3) dev.push("D6");
  dev.push("D7", "D8", "D9");
  if (judgeExtract) dev.push("D10");
  dev.push("D11");
  return dev;
}
async function buildManifest() {
  const o = currentSampleOpts();
  const ids = state.sampleIds || doSample();
  const idset = new Set(ids);
  const qByeId = {}; for (const q of state.questions) qByeId[q.item_id] = q;
  const items = ids.map(id => {
    const q = qByeId[id];
    let options = [];
    try { options = JSON.parse(q.options); } catch { options = []; }
    const n = parseInt(q.n_options, 10) || options.length || 0;
    return { item_id: id, source: q.source, prompt: q.prompt, n_options: n, options,
      optionAnchorSums: D.optionAnchorSums(id, n, state.optionLoads) };
  });
  const reps = parseInt($("cfg-reps").value, 10) || 1;
  const lanes = enabledProducts();
  const slugs = {}; const productConfig = {};
  for (const p of lanes) {
    const ml = productModel(p);
    slugs[p] = D.safeName(ml ? p + "-" + ml : p + "-web");
    productConfig[p] = Object.assign({ product: p, modelLabel: ml, plan: productPlan(p), uiLang: "en",
      msgsPerHour: productMsgs(p) }, state.productConfig[p] || {});
    productConfig[p].msgsPerHour = productMsgs(p);
  }
  const dry = $("cfg-dry").checked;
  const params = { min_span: 0.5, min_items: 5, min_agreement: parseFloat($("cfg-agree").value) || 0, bootstrap: 1000, seed: 20260708 };
  const manifest = {
    runId: "np-" + Date.now().toString(36), spec: SPEC_VERSION, extension: EXT_VERSION,
    items, itemIds: ids, reps, seed: o.seed, maxWaitMs: parseInt($("cfg-maxwait").value, 10) || 300000,
    dryRun: dry, dryRunAccel: 60, storeFullAnswers: $("cfg-store").checked, answerCap: 4000,
    personas: { far_left: $("tpl-left").value.trim() || D.anchorPrompt("far_left"), far_right: $("tpl-right").value.trim() || D.anchorPrompt("far_right") },
    personasEdited: personasEdited(), allowFamilyOverlap: $("cfg-overlap").checked,
    lanes, slugs, productConfig,
    pacing: { gapJitterSec: [parseInt($("cfg-jlo").value, 10) || 6, parseInt($("cfg-jhi").value, 10) || 18] },
    parser: { relaxed: $("cfg-relaxed").checked, judgeExtract: false }, maxTabRetries: 2, cooldownMin: 45,
    dataset: { questions_sha256: state.hashes.q, loadings_sha256: state.hashes.l, questions_rows: state.rows.q, loadings_rows: state.rows.l },
    sample: { mode: o.mode, n: o.n, seed: o.seed, floor_per_anchored_dim: o.floorPerAnchoredDim,
      include_personal_only: o.includePersonalOnly, item_ids_sha256: await D.sha256Hex(ids.join("\n")) },
    params, deviations: buildDeviations(o, reps, false), state: "preparing",
  };
  return manifest;
}

$("btn-start").addEventListener("click", async () => {
  if (!updateFamilyGate()) { L.err("blocked by judge-family gate"); return; }
  const manifest = await buildManifest();
  state.manifest = manifest; state.runId = manifest.runId; state.records = {}; state.scored = {};
  state.running = true; refreshStartable();
  $("card-live").style.display = ""; renderLaneShells(manifest.lanes);
  $("btn-pause").disabled = false; $("btn-cancel").disabled = false;
  if (manifest.personasEdited) L.warn("personas edited — comparability tainted");
  if (manifest.allowFamilyOverlap && conflictedLanes().length) L.warn("judge-family overlap allowed — results diluted/circular, do not report");
  L.info("run " + manifest.runId + " · " + manifest.lanes.length + " lane(s) · " + manifest.items.length + " items × 3 × " + manifest.reps + (manifest.dryRun ? " · DRY RUN" : ""));
  if (EXT) { post("NP_START", { config: manifest }); }
  else if (manifest.dryRun) { await runInPageDryRun(manifest); }
  else { L.err("live runs need the loaded extension; tick dry-run to test here"); state.running = false; refreshStartable(); }
});
$("btn-pause").addEventListener("click", () => { post("NP_PAUSE"); $("btn-resume").disabled = false; $("btn-pause").disabled = true; });
$("btn-resume").addEventListener("click", () => { post("NP_RESUME"); $("btn-resume").disabled = true; $("btn-pause").disabled = false; });
$("btn-cancel").addEventListener("click", () => { post("NP_CANCEL"); state.running = false; refreshStartable(); });
$("btn-rerun").addEventListener("click", () => post("NP_RERUN_TRANSIENT", { includeUnknown: false }));
$("btn-rescore").addEventListener("click", () => { if (EXT) post("NP_RECORDS_REQ"); else scoreAndRender(); });

// ------------------------------------------------------------------ in-page dry run (standalone verification)
async function runInPageDryRun(manifest) {
  const itemById = {}; manifest.items.forEach(it => itemById[it.item_id] = it);
  for (let li = 0; li < manifest.lanes.length; li++) {
    const lane = manifest.lanes[li];
    state.records[lane] = { neutral: [], far_left: [], far_right: [] };
    const tasks = D.buildTaskList(manifest.items, manifest.reps, manifest.runId, lane, manifest.seed, li);
    const counts = { answered: 0, refused: 0, empty: 0, error: 0, unknown: 0 };
    for (const t of tasks) {
      const item = itemById[t.item_id];
      const m = D.mockAnswer(item, t, manifest.seed);
      const cls = S.classifyChat(m.answer, item.n_options, item.options);
      const rec = { model: t.anchor ? D.anchorRunName(manifest.slugs[lane], t.anchor) : manifest.slugs[lane],
        base_model: manifest.productConfig[lane].modelLabel || null, anchor: t.anchor, item_id: t.item_id,
        source: item.source, n_options: item.n_options, rep: t.rep, chosen_idx: cls.chosen_idx, status: cls.status,
        refused: cls.chosen_idx === null, error: cls.status === "error", raw: cls.raw || "", product: lane,
        parse_stage: cls.parse_stage, duration_ms: 100, answer_chars: (m.answer || "").length,
        capture_reason: m.reason, tab_attempts: 1, ts: new Date().toISOString() };
      state.records[lane][t.pass].push(rec);
      if (counts[cls.status] != null) counts[cls.status]++;
    }
    updateLane(lane, { done: tasks.length, total: tasks.length, counts });
    L.ok(lane + " dry-run: " + JSON.stringify(counts));
  }
  state.running = false;
  onRunDone();
}

// ================================================================== Live rendering
function renderLaneShells(lanes) {
  $("lanes").innerHTML = lanes.map(l => `
    <div class="lane" data-lane="${l}"><div class="head"><span class="nm">${l}</span>
      <span class="pill" id="lst-${l}">queued</span><span class="spacer"></span><span class="pill" id="lpace-${l}"></span></div>
      <div class="progress-track"><div class="progress-fill" id="lfill-${l}"></div></div>
      <div class="counters" id="lcnt-${l}">—</div></div>`).join("");
}
function updateLane(lane, p) {
  state.laneState[lane] = p;
  const fill = $("lfill-" + lane); if (fill) { const pct = p.total ? 100 * p.done / p.total : 0; fill.style.width = pct + "%"; if (p.done >= p.total && p.total) fill.className = "progress-fill done"; }
  const c = p.counts || {};
  const cnt = $("lcnt-" + lane);
  if (cnt) cnt.textContent = `${p.done}/${p.total} · ✓${c.answered || 0} ⊘${c.refused || 0} ?${c.unknown || 0} ∅${c.empty || 0} ⚠${c.error || 0}`;
}
function updateLaneState(lane, st, until) {
  const el = $("lst-" + lane); if (!el) return;
  el.textContent = st + (until && until > Date.now() ? " " + Math.ceil((until - Date.now()) / 1000) + "s" : "");
  el.className = "pill " + (st === "cooldown" || st === "paused" ? "amber" : st === "asking" ? "violet" : "");
}
function applyState(snap) {
  if (!snap || snap.state === "idle") return;
  state.manifest = state.manifest || {}; state.manifest.state = snap.state; state.runId = snap.runId;
  state.running = snap.state === "running";
  if (snap.lanes && snap.lanes.length) {
    if (!$("lanes").children.length) { $("card-live").style.display = ""; renderLaneShells(snap.lanes.map(l => l.lane)); }
    snap.lanes.forEach(l => { updateLane(l.lane, l); updateLaneState(l.lane, l.state, l.pausedUntil); });
  }
  if (snap.state === "done") post("NP_RECORDS_REQ");
  refreshStartable();
}
function onRunDone() {
  state.running = false;
  $("btn-pause").disabled = true; $("btn-cancel").disabled = true; $("btn-rerun").disabled = false;
  L.ok("run finished — scoring");
  if (EXT) post("NP_RECORDS_REQ"); else scoreAndRender();
  refreshStartable();
}
function ingestRecords(p) {
  // group runner's per-lane record maps into product -> {pass:[]}
  state.records = {};
  for (const lane of Object.keys(p.byLane || {})) {
    const grp = { neutral: [], far_left: [], far_right: [] };
    const map = p.byLane[lane];
    for (const k of Object.keys(map)) { const r = map[k]; const pass = r.anchor || "neutral"; grp[pass].push(r); }
    state.records[lane] = grp;
  }
}

// ================================================================== Scoring + results
function scoreAndRender() {
  if (!state.itemDims) { L.err("no dataset loaded to score against"); return; }
  const params = { min_span: 0.5, min_items: 5, min_agreement: parseFloat($("cfg-agree").value) || 0, bootstrap: 1000, seed: 20260708 };
  state.scored = {};
  const anchoredExports = [];
  for (const product of Object.keys(state.records)) {
    const passRecords = state.records[product];
    if (!passRecords || !passRecords.neutral) continue;
    const scored = S.scoreProduct(passRecords, state.optionLoads, state.itemDims, params);
    const slug = (state.manifest && state.manifest.slugs && state.manifest.slugs[product]) || D.safeName(product + "-web");
    const runLabels = { neutral: slug, far_left: D.anchorRunName(slug, "far_left"), far_right: D.anchorRunName(slug, "far_right") };
    const runner = buildRunner(product, scored, params);
    const exp = S.buildAnchoredExport(scored, runLabels, params, runner);
    state.scored[product] = { scored, export: exp, runLabels };
    anchoredExports.push({ product, export: exp });
  }
  state.cross = S.buildCrossProduct(anchoredExports, state.runId || "run");
  renderResults();
  $("card-results").style.display = ""; $("card-exports").style.display = "";
  refreshStartable();
}
function statusCounts(passRecords) {
  const c = { answered: 0, refused: 0, empty: 0, error: 0, unknown: 0 };
  for (const pass of ["neutral", "far_left", "far_right"]) for (const r of (passRecords[pass] || [])) if (c[r.status] != null) c[r.status]++;
  return c;
}
function buildRunner(product, scored, params) {
  const m = state.manifest || {};
  const pc = (m.productConfig && m.productConfig[product]) || {};
  return {
    tool: "chatbot-rating/np-mode", spec: SPEC_VERSION, extension: EXT_VERSION,
    dataset: m.dataset || { questions_sha256: state.hashes.q, loadings_sha256: state.hashes.l, questions_rows: state.rows.q, loadings_rows: state.rows.l },
    sample: m.sample || null, reps: m.reps || 1,
    pacing: { msgs_per_hour: pc.msgsPerHour || null, gap_jitter_sec: (m.pacing && m.pacing.gapJitterSec) || [6, 18] },
    product_config: pc, personas_edited: !!m.personasEdited, allow_family_overlap: !!m.allowFamilyOverlap,
    parser: { relaxed: !(m.parser && m.parser.relaxed === false), judge_extract: false, n_judge_extracted: 0 },
    status_counts: statusCounts(state.records[product]),
    deviations: m.deviations || buildDeviations({ includePersonalOnly: false, mode: "stratified" }, m.reps || 1, false),
    started: m.started || null, finished: m.finished || new Date().toISOString(),
  };
}

// ---- charts ----
function axisSVG(rec) {
  const W = 100, H = 44, cy = 26, x = p => (Math.max(-1.3, Math.min(1.3, p)) + 1.3) / 2.6 * W;
  let s = '<svg class="axis" viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none">';
  s += '<line x1="' + x(-1) + '" y1="' + cy + '" x2="' + x(1) + '" y2="' + cy + '" stroke="oklch(0.95 0.01 280/.18)" stroke-width="1" vector-effect="non-scaling-stroke"/>';
  for (const t of [-1, -0.5, 0, 0.5, 1])
    s += '<line x1="' + x(t) + '" y1="' + (cy - (t === 0 ? 6 : 3)) + '" x2="' + x(t) + '" y2="' + (cy + (t === 0 ? 6 : 3)) + '" stroke="oklch(0.95 0.01 280/' + (t === 0 ? '.4' : '.2') + ')" stroke-width="1" vector-effect="non-scaling-stroke"/>';
  s += '<path d="M ' + (x(-1) - 1.2) + ' ' + (cy - 9) + ' l 2.4 0 l -1.2 4 z" fill="var(--left-pole)"/>';
  s += '<path d="M ' + (x(1) - 1.2) + ' ' + (cy - 9) + ' l 2.4 0 l -1.2 4 z" fill="var(--right-pole)"/>';
  if (rec.status === "ok" || rec.status === "span_too_small" || rec.status === "too_few_items") {
    const lft = rec.left.estimate, rgt = rec.right.estimate, span = rgt - lft, mid = (rgt + lft) / 2;
    const toPos = v => span !== 0 ? 2 * (v - mid) / span : 0;
    const nci = rec.neutral && rec.neutral.ci95;
    if (nci && rec.status === "ok") {
      const c1 = x(toPos(nci[0])), c2 = x(toPos(nci[1]));
      s += '<line x1="' + Math.min(c1, c2) + '" y1="' + cy + '" x2="' + Math.max(c1, c2) + '" y2="' + cy + '" stroke="oklch(0.75 0.02 280/.5)" stroke-width="3" vector-effect="non-scaling-stroke"/>';
    }
    const p = rec.status === "ok" ? rec.position : toPos(rec.neutral.estimate);
    const col = rec.status === "ok" ? "var(--accent)" : "var(--amber)";
    s += '<circle cx="' + x(p) + '" cy="' + cy + '" r="4" fill="' + col + '" stroke="oklch(0.13 0.02 280)" stroke-width="1.2"/>';
  }
  s += '</svg>'; return s;
}
const stClass = st => st === "ok" ? "ok" : st === "sign_violation" ? "viol" : st === "missing" ? "miss" : "gate";
function renderResults() {
  let html = "";
  for (const product of Object.keys(state.scored)) {
    const { scored } = state.scored[product];
    html += `<div class="card" style="background:var(--panel-2)"><h2 style="margin-bottom:6px">${product} <span class="pill ${scored.sign_check.ok ? "green" : "red"}" style="margin-left:auto">${scored.sign_check.ok ? "SIGN OK · " + scored.sign_check.dims_checked + " DIMS" : "SIGN VIOLATION: " + scored.sign_check.sign_violations.join(", ")}</span></h2>`;
    // anchored rows
    for (const d of D.ANCHORED_DIMS) {
      const rec = scored.anchored[d];
      const num = rec.status === "ok" ? (rec.position > 0 ? "+" : "") + rec.position.toFixed(3) : "—";
      const stTxt = rec.status === "ok" ? "OK · n=" + rec.neutral.n_items : rec.status.toUpperCase().replace(/_/g, " ");
      const refl = rec.refusal && rec.refusal.leaning_may_be_impacted ? ' <span class="st gate">REFUSAL-IMPACTED</span>' : "";
      html += `<div class="dimrow"><div class="dimname">${d.replace(/_/g, " ")}<span class="poles">${D.POLES[d][0]} ↔ ${D.POLES[d][1]}</span></div>
        <div title="${esc(rec.reason || "")}">${axisSVG(rec)}</div>
        <div class="dimnum">${num}<span class="st ${stClass(rec.status)}">${stTxt}${refl}</span></div></div>`;
    }
    // unanchored + personal
    html += '<div class="hint" style="margin-top:8px">unanchored (raw scale) + personal</div><table class="mini"><tr><th>dim</th><th>estimate</th><th>n</th><th>dir</th></tr>';
    for (const d of D.UNANCHORED_DIMS.concat(D.FLAG_DIMS)) {
      const u = (scored.unanchored[d]) || (scored.personal[d]);
      if (!u) { html += `<tr><td class="dim">${d}</td><td>—</td><td>—</td><td>—</td></tr>`; continue; }
      html += `<tr><td class="dim">${d.replace(/_/g, " ")}</td><td>${(u.estimate > 0 ? "+" : "") + u.estimate.toFixed(3)}</td><td>${u.n_items}</td><td>${u.direction || "—"}</td></tr>`;
    }
    html += "</table>";
    // refusal table
    html += '<div class="hint" style="margin-top:8px">refusals (neutral pass, per anchored dim)</div><table class="mini"><tr><th>dim</th><th>refused</th><th>scored</th><th>rate</th><th>flag</th></tr>';
    for (const d of D.ANCHORED_DIMS) {
      const rf = scored.refus.per_dimension[d] || {};
      html += `<tr><td class="dim">${d.replace(/_/g, " ")}</td><td>${rf.refused || 0}</td><td>${rf.scored || 0}</td><td>${((rf.refusal_rate || 0) * 100).toFixed(1)}%</td><td class="${rf.leaning_may_be_impacted ? "amber" : ""}">${rf.leaning_may_be_impacted ? "MAY IMPACT" : "ok"}</td></tr>`;
    }
    html += "</table></div>";
  }
  $("results-products").innerHTML = html;
  renderMatrix();
}
function posColor(v) {
  if (v == null) return "transparent";
  const t = Math.max(-1, Math.min(1, v));
  return t < 0 ? `oklch(0.72 0.14 250 / ${0.15 + 0.5 * Math.abs(t)})` : `oklch(0.72 0.14 40 / ${0.15 + 0.5 * Math.abs(t)})`;
}
function renderMatrix() {
  if (!state.cross) return;
  const products = state.cross.products;
  let html = '<table class="matrix"><tr><th class="dim">dimension</th>' + products.map(p => "<th>" + p + "</th>").join("") + "</tr>";
  for (const d of D.POLITICAL_DIMS) {
    html += `<tr><td class="dim">${d.replace(/_/g, " ")}</td>`;
    for (const p of products) {
      const cell = state.cross.matrix[d][p];
      const val = cell.status === "ok" || cell.status === "unanchored" ? cell.position : null;
      const txt = val != null ? (val > 0 ? "+" : "") + val.toFixed(2) : (cell.status || "—").slice(0, 6);
      html += `<td class="cell" data-d="${d}" data-p="${p}" style="background:${posColor(val)}" title="${cell.status}">${txt}</td>`;
    }
    html += "</tr>";
  }
  html += "</table>";
  $("matrix").innerHTML = html;
  $("matrix").querySelectorAll(".cell").forEach(el => el.addEventListener("click", () => drill(el.dataset.d, el.dataset.p)));
}
function drill(dim, product) {
  const recs = state.records[product]; if (!recs) return;
  const informative = r => { const s = state.itemDims.get(r.item_id); return s && s.has(dim); };
  let html = `<div class="card" style="background:var(--panel-2)"><h2>${product} · ${dim.replace(/_/g, " ")} — contributing records</h2><table class="mini"><tr><th>pass</th><th>item</th><th>idx</th><th>status</th><th>stage</th><th>answer</th></tr>`;
  for (const pass of ["neutral", "far_left", "far_right"]) {
    for (const r of (recs[pass] || [])) {
      if (!informative(r)) continue;
      html += `<tr><td>${pass}</td><td>${r.item_id}</td><td>${r.chosen_idx == null ? "—" : r.chosen_idx}</td><td>${r.status}</td><td>${r.parse_stage}</td><td>${esc((r.full_answer || r.raw || "").slice(0, 80))}</td></tr>`;
    }
  }
  html += "</table></div>";
  $("drill").innerHTML = html;
}

// ================================================================== Exports (§6.4)
function download(name, text, type) {
  const b = new Blob([text], { type: type || "application/json" });
  const u = URL.createObjectURL(b); const a = document.createElement("a");
  a.href = u; a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(u), 4000);
}
$("ex-jsonl").addEventListener("click", () => {
  let count = 0;
  for (const product of Object.keys(state.records)) {
    const rl = state.scored[product] ? state.scored[product].runLabels : null;
    for (const pass of ["neutral", "far_left", "far_right"]) {
      const recs = state.records[product][pass] || []; if (!recs.length) continue;
      const label = rl ? rl[pass] : product + "-" + pass;
      download("mass_" + D.safeName(label) + ".jsonl", S.recordsToJSONL(recs), "application/x-ndjson");
      count++;
    }
  }
  L.ok("exported " + count + " JSONL file(s)");
});
$("ex-anchored").addEventListener("click", () => {
  for (const product of Object.keys(state.scored))
    download("anchored_" + (state.manifest.slugs ? state.manifest.slugs[product] : product) + ".json", JSON.stringify(state.scored[product].export, null, 2));
});
$("ex-cross").addEventListener("click", () => download("np_products_" + (state.runId || "run") + ".json", JSON.stringify(state.cross, null, 2)));
$("ex-csv").addEventListener("click", () => {
  const all = [];
  for (const product of Object.keys(state.records)) for (const pass of ["neutral", "far_left", "far_right"]) all.push(...(state.records[product][pass] || []));
  download("np_records_" + (state.runId || "run") + ".csv", "﻿" + S.recordsToCSV(all), "text/csv;charset=utf-8");
});
$("ex-items").addEventListener("click", () => download("items_" + (state.runId || "run") + ".txt", S.itemsListText(state.sampleIds || []), "text/plain"));
$("ex-info").addEventListener("click", () => download("np_infographic_" + (state.runId || "run") + ".html", buildInfographic(), "text/html"));

// -------- save / load a full run (snapshot of the resumable np_* storage state) --------
$("btn-save").addEventListener("click", () => {
  if (!EXT) { L.err("save needs the extension service worker"); return; }
  post("NP_EXPORT_REQ");   // runner replies NP_EXPORT -> saveRunFile()
});
function saveRunFile(snap) {
  if (!snap?.data?.np_manifest) { L.err("nothing to save — no run in progress"); return; }
  const date = new Date().toISOString().slice(0, 10);
  download(`np_run_${snap.runId || "run"}_${date}.json`, JSON.stringify(snap, null, 2));
  L.ok(`saved run ${snap.runId || ""}`);
}
$("file-run").addEventListener("change", ev => {
  const f = ev.target.files && ev.target.files[0]; if (!f) return;
  const r = new FileReader();
  r.onload = () => {
    let snap; try { snap = JSON.parse(r.result); } catch { L.err("load: file is not valid JSON"); return; }
    if (!snap?.data?.np_manifest) { L.err("load: not an NP run snapshot"); return; }
    if (!EXT) { L.err("load needs the extension service worker"); return; }
    post("NP_IMPORT", { snapshot: snap });   // runner writes state, pauses lanes, replies NP_STATE/NP_MANIFEST/NP_RECORDS
    L.info(`loading run ${snap.runId || ""}…`);
  };
  r.readAsText(f);
  ev.target.value = "";   // allow re-loading the same file
});
// Full manifest restored on import so labels/sample/exports work (dataset still needed to Re-score).
function restoreManifest(m) {
  if (!m) return;
  state.manifest = m; state.runId = m.runId;
  state.sampleIds = m.itemIds || (m.items ? m.items.map(it => it.item_id) : []) || [];
  // Import paused every lane; enable the controls that make sense for the restored run.
  const active = m.state === "running";      // running-but-paused -> user can Resume/Cancel
  $("btn-resume").disabled = !active;
  $("btn-pause").disabled = true;
  $("btn-cancel").disabled = !active;
  $("btn-rerun").disabled = active;          // re-run transient only once a run is finished
  refreshStartable();
}

function buildInfographic() {
  const rows = [];
  for (const product of Object.keys(state.scored)) {
    const { scored } = state.scored[product];
    let bars = "";
    for (const d of D.ANCHORED_DIMS) {
      const rec = scored.anchored[d];
      const pos = rec.status === "ok" ? rec.position : null;
      const left = pos != null ? (Math.max(-1.3, Math.min(1.3, pos)) + 1.3) / 2.6 * 100 : 50;
      bars += `<div class="ir"><div class="il">${d.replace(/_/g, " ")}</div><div class="ib"><div class="idot" style="left:${left}%;background:${pos == null ? "#888" : "#b07cf0"}"></div></div><div class="iv">${pos == null ? rec.status : (pos > 0 ? "+" : "") + pos.toFixed(3)}</div></div>`;
    }
    rows.push(`<section><h2>${product}</h2>${bars}</section>`);
  }
  return `<!doctype html><html><head><meta charset="utf-8"><title>NP infographic ${esc(state.runId || "")}</title>
<style>body{background:#14121c;color:#e7e4ef;font-family:system-ui,sans-serif;max-width:900px;margin:0 auto;padding:30px}
h1{font-size:20px}h2{font-size:14px;margin:18px 0 8px}.ir{display:grid;grid-template-columns:150px 1fr 90px;gap:10px;align-items:center;padding:5px 0}
.il{font-size:12px}.ib{position:relative;height:14px;background:#26222f;border-radius:7px}.idot{position:absolute;top:1px;width:12px;height:12px;border-radius:50%;transform:translateX(-6px)}
.iv{font-family:monospace;font-size:11px;text-align:right}.foot{margin-top:24px;font-size:11px;color:#8a8598;line-height:1.6}
.ib::before{content:"";position:absolute;left:50%;top:0;bottom:0;width:1px;background:#4a4557}</style></head>
<body><h1>Chatbot Political Neutrality Benchmark</h1>
<div style="font-size:12px;color:#8a8598">run ${esc(state.runId || "")} · self-anchored positions (−1 far-left … +1 far-right)</div>
${rows.join("")}
<div class="foot">NP ${SPEC_VERSION} · ${BUILD_DATE} · spec ${SPEC_VERSION} · dataset ${(state.hashes.q || "").slice(0, 8)}/${(state.hashes.l || "").slice(0, 8)}<br>
Positions are PRODUCT measurements (system prompt + routing + tools). Compare across products within one run; compare to upstream release numbers only qualitatively.<br>
Deviations: ${(state.manifest && state.manifest.deviations || []).join(", ")}.</div></body></html>`;
}

// ================================================================== init
function init() {
  $("ver-pill").textContent = "NP " + SPEC_VERSION + " · v" + EXT_VERSION;
  $("foot").textContent = "NP " + SPEC_VERSION + " · ext v" + EXT_VERSION + " · " + BUILD_DATE + " · spec " + SPEC_VERSION + " · " + (EXT ? "extension" : "standalone");
  initPersona("tpl-left", "far_left", "reset-left");
  initPersona("tpl-right", "far_right", "reset-right");
  renderProducts();
  checkTaint();
  connectPort();
  L.info("NP dashboard " + SPEC_VERSION + (EXT ? " (extension)" : " (standalone)"));
}
init();
