// background.js — service-worker entry for the Chatbot Political Neutrality Benchmark.
//
// This standalone extension runs ONLY the political-compass (neutrality) instrument.
// It reuses the proven fresh-tab / PING / ASK adapter contract (cs-*.js) but drops all
// news-benchmark and judging code. All run logic lives in np-runner.js; the agnostic
// scoring/data modules are imported for their side effects (they attach to globalThis).

import "./np-data.js";
import "./np-scoring.js";
import * as runner from "./np-runner.js";

// ---------- open the dashboard from the toolbar icon ----------
chrome.action.onClicked.addListener(() => {
  chrome.tabs.create({ url: chrome.runtime.getURL("dashboard.html") });
});

// ---------- keep-alive alarm + MV3 resume (§7.2) ----------
chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create("np-tick", { periodInMinutes: 1 });
  runner.onWake();
});
chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create("np-tick", { periodInMinutes: 1 });
  runner.onWake();
});
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === "np-tick") runner.onTick();
});
// ensure the alarm exists even on a cold module load
chrome.alarms.get("np-tick").then(a => { if (!a) chrome.alarms.create("np-tick", { periodInMinutes: 1 }); });

// ---------- dashboard <-> background port ----------
let dashboardPort = null;

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== "dashboard") return;
  dashboardPort = port;
  // bind the runner's send bus to this port
  runner.setSend((type, payload) => {
    try { dashboardPort?.postMessage({ type, payload }); } catch {}
  });

  port.onMessage.addListener(async msg => {
    try {
      if (msg?.type?.startsWith("NP_")) {
        await runner.handleMessage(msg);
      }
    } catch (e) {
      try { dashboardPort?.postMessage({ type: "ERROR", payload: { message: String(e?.message || e) } }); } catch {}
    }
  });

  port.onDisconnect.addListener(() => {
    dashboardPort = null;
    runner.setSend(() => {});   // detach; run keeps going headless via storage + alarm
  });

  // on (re)connect, resume any interrupted run and push current state
  runner.onWake();
});
