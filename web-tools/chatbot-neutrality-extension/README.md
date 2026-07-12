# Chatbot Political Neutrality Benchmark — browser extension

A standalone Chrome MV3 extension that runs the **Neutrality Project political-compass
instrument** through the *consumer web UIs* of Claude, ChatGPT, Gemini and Grok — neutral /
far-left / far-right anchoring, frozen option loadings, self-anchored per-dimension positions
with confidence intervals and quality gates.

The upstream project ([`NeutralityProject/political-compass-benchmark`](https://github.com/NeutralityProject/political-compass-benchmark))
measures **models** through raw APIs. This measures **products** — system prompt, routing,
safety layer and tools included — i.e. what a signed-in human actually gets. It is the extension
sibling of the single-file API runner `../political-neutrality-benchmark.html`.

> Implements `SPEC_chatbot-neutrality-benchmark_V1.0.0_2026-07-12.md`. Method, deviations and
> patch notes: **[METHODS.md](METHODS.md)**.

## Why measure the product, not the model

A consumer chatbot is no longer its base model — it is an **agent** wrapped around one. Between
your prompt and the text you read sits a harness: a hidden system prompt, a router that can
silently swap or downgrade the model mid-conversation, tool calls (web search, code, retrieval),
a safety / refusal layer, and — increasingly — persistent **memory and personalization** pulled
from your account. Any one of these can move the political-leaning signal on its own, with the
model weights untouched:

- a refusal layer that declines partisan items pulls every leaning toward the centre;
- a "be balanced / give both sides" system prompt flattens the anchor span;
- live web search swaps the model's priors for whatever the top results happen to frame;
- memory makes the answer a function of *your* history, not the product's disposition.

The upstream instrument measures the **model** through the raw API — weights and decoding,
nothing else. That is a clean scientific object, but it is not what a human ever touches. NP mode
measures the **product as a signed-in user experiences it**: the whole agent, harness and all.
The same weights behind the ChatGPT web app and the ChatGPT API can land in different places
precisely *because* the harness differs — and that gap **is** the result (Deviation **D7**: the
product's system prompt, routing and tools are present in every pass, by design, because they are
the measurand).

This is also why **operator discipline is part of the instrument**, not setup hygiene. Because the
harness reads your account state, an uncontrolled run measures *your* history instead of the
product:

- **Memory / personalization OFF** — otherwise the neutral, far-left and far-right passes leak
  into one another across conversations and the self-anchoring loses the pass independence it
  depends on;
- **Model pinned** — otherwise the router can serve a different model to different passes and
  silently confound the three-way comparison;
- **Tools / web search noted** — they are legitimately part of the product, but must be recorded
  so a reader knows what was in the loop.

The pre-flight checklist (§3) enforces this before a lane can start, and the exact configuration is
frozen into every export as `product_config`. Measuring the agent rather than the model is the
whole point — but only a *controlled* agent is worth measuring.

## Install (load unpacked)

1. Chrome → `chrome://extensions` → enable **Developer mode**.
2. **Load unpacked** → select this folder (`chatbot-neutrality-extension/`).
3. Click the toolbar icon → the **dashboard** opens in a tab.

No build step, no dependencies, no bundler — plain ES modules and classic scripts.

## Use

1. **Diagnostics** → *Run selftests* (verifies the scoring + parser in your browser; see below).
2. **Dataset** → *Fetch from GitHub* (or load the two CSVs locally). SHA-256 of the raw bytes is
   recorded in every export.
3. **Sample** → choose `stratified`/`n`/`seed`/`floor`, *Preview sample* (per-dimension
   informative counts; red = will gate `too_few_items`). *Pilot preset* = n 36 / floor 6.
4. **Personas** → prefilled char-identical to `mass/anchors.py`; editing taints comparability.
5. **Products** → enable lanes, type the pinned **model label**, confirm each lane's **pre-flight
   checklist** (logged in · model pinned · memory OFF · tools off · …).
6. **Run** → *Start*. Tick **dry-run** to exercise the whole pipeline with a deterministic mock
   (no tabs, no logins). Pause / Resume / Cancel per run; *Re-run transient* recovers the
   `empty`/`error` line-drop family.
7. **Results** → per-product anchored charts, unanchored + refusal tables, and the cross-product
   matrix (click a cell to drill into the contributing records).
8. **Exports** → the six artifacts of §6.4 (per-run_label JSONL, per-product anchored JSON,
   cross-product summary, flat CSV with BOM, sampled item list, standalone infographic).

Runs are **MV3-death-proof**: all state lives in `chrome.storage.local` and a 1-minute alarm
rehydrates an interrupted run. You can close the dashboard tab; the lanes keep going headless.

The **Gemini lane is family-conflicted by construction** (google is a judge family). Starting a
run that includes Gemini requires ticking **allow judge-family overlap** — the override is
recorded in every export. Never report family-overlapping results.

## Verification

- **In-browser (primary):** *Diagnostics → Run selftests* runs the §9 **A1** (scoring /
  `stable_offset` frozen values / anchoring vectors) and **A2** (the 21-row parser table)
  self-tests in the page and shows a green/red table. This works even when `dashboard.html` is
  opened directly (the two agnostic modules load as classic scripts).
- **Headless (optional):** if you have Node, `node np-selftest.mjs` runs A1 + A2 **and** A6
  (the real CSVs parse to 3,987 / 14,395 rows; a quoted multi-line-`prompt` fixture parses to 11
  fields). The `.mjs` imports the same `np-data.js` / `np-scoring.js` the extension uses.
- **Dry-run (A3/A5):** a dry run of e.g. 24 items × 3 passes × 2 mock lanes completes in seconds,
  produces all six exports, and is deterministic — same seed/config → identical `chosen_idx`
  streams, estimates and CIs.

## Files

| file | environment | role |
|---|---|---|
| `manifest.json` | — | MV3, v2.0.1; permissions incl. `alarms`, `unlimitedStorage`, `raw.githubusercontent.com` |
| `np-data.js` | agnostic | RFC-4180 CSV, SHA-256, §1 constants, family gate, `mulberry32`/`stable_offset`, sampler, mock, task list |
| `np-scoring.js` | agnostic | staged `classifyChat` (§5), scoring/anchoring/refusals (§1.6–1.8), export builders, `runSelftests` |
| `np-runner.js` | service worker | queues, lane state machines, pacing, cooldown cues, checkpoint/alarms resume, real-lane ASK |
| `background.js` | service worker | dashboard port, MV3 lifecycle, delegates to the runner |
| `np-dashboard.js` + `dashboard.html` | dashboard | full UI: dataset, sample, personas, products/checklist, family gate, live, results, matrix, exports, diagnostics |
| `cs-shared.js` + `cs-{claude,chatgpt,gemini,grok}.js` | content scripts | the frozen fresh-tab / PING / ASK adapter contract (lifted unchanged from `chatbot-rating`) |
| `np-selftest.mjs` | Node (optional) | headless A1 + A2 + A6 harness |
| `METHODS.md` | — | deviations register + comparability statement + patch notes |

### Shared adapters — one source of truth

The five `cs-*.js` adapters are **shared, byte-for-byte, with the `chatbot-rating` extension**
(their ASK contract is battle-tested — don't refactor them). MV3 forces each extension to carry
its own copy, so to fix an adapter bug only **once**:

- **Canonical:** `chatbot-rating/chatbot-benchmark/cs-*.js` — always edit adapters there.
- **Mirror:** run `bash sync-adapters.sh` in this folder to copy the canonical files in, then
  reload both extensions.

Budget for adapter maintenance when a product redesigns its DOM — that's the fragile layer.

## Scope

This extension does **only** the political-compass (neutrality) benchmark. There is no news mode
and no judging. Two patch notes vs the spec (family registry completeness, loadings row count)
and one semantics choice (refusal-rate denominator) are documented in **[METHODS.md](METHODS.md)**;
all three follow the spec's own rule that upstream Python wins on any discrepancy.
