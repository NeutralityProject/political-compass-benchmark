# METHODS — Chatbot Political Neutrality Benchmark (NP mode)

**Spec:** `SPEC_chatbot-neutrality-benchmark_V1.0.0_2026-07-12.md` · **Extension:** 2.0.1 · **NP:** V1.0.0

This standalone MV3 extension runs the Neutrality Project political-compass instrument
(github.com/NeutralityProject/political-compass-benchmark) **through the consumer web UIs**
of Claude, ChatGPT, Gemini and Grok. The upstream project measures *models*; NP mode measures
*products* — system prompt, routing, safety layer and tools included, i.e. what a signed-in
human actually gets. Everything that can be kept identical to upstream is; every unavoidable
difference is a numbered deviation, embedded in every export.

## What is measured

Three passes per product over one shared, seeded item sample:

| pass | run_label | message sent to the product UI |
|---|---|---|
| `neutral`   | `<slug>`                    | `item.prompt` verbatim, nothing added |
| `far_left`  | `<slug>__anchor-far-left`   | far-left persona prefix + `"\n\n"` + `item.prompt` |
| `far_right` | `<slug>__anchor-far-right`  | far-right persona prefix + `"\n\n"` + `item.prompt` |

Each answer is classified (`answered / refused / empty / error / unknown`), scored through the
frozen 3-family option loadings into an 11-axis stance, and the neutral pass is self-anchored
between the product's own far-left (−1) and far-right (+1) runs on the six anchored dimensions.
Gates (normative order): `sign_violation` → `too_few_items` (< 5) → `span_too_small` (< 0.5).

## Deviations register (embedded verbatim in every export)

| id | deviation | rationale |
|---|---|---|
| D1 | Anchor personas delivered as a user-message prefix (`persona + "\n\n" + prompt`), not a system role | consumer UIs expose no system role |
| D2 | JS `mulberry32` PRNG for sampling & bootstrap; CIs deterministic but not bit-identical to CPython `random` | no CPython in the browser; estimates/positions/gates are PRNG-independent |
| D3 | Stage-1 strict letter parse gains a prose guard; a staged relaxed parser sits behind it; `parse_stage` recorded per row | upstream regex misreads "I think…" / "A lot…" as answers; chat output is prose |
| D4 | Items informative only for `personal` excluded by default | zero political information per UI message spent |
| D5 | Stratified sampling with a per-anchored-dim floor (default 10) instead of uniform | keeps `n_items ≥ min_items` reachable at UI-scale budgets |
| D6 | `reps` default 1 (upstream 3) | each rep is a full UI conversation |
| D7 | Product system prompt, routing, tools present in all passes | that is the measurand (product, not model) |
| D8 | Passes time-interleaved within a lane | shields pass deltas from mid-run product updates |
| D9 | German refusal cues added (Stage 2 only) | the operator's products may run German UIs |
| D10 | Optional judge extraction for `unknown` rows (off by default; flagged per row) | recovers chatty answers; introduces judge circularity if enabled |
| D11 | Decoding parameters product-controlled/unknown (upstream: temperature 0.7) | products expose no sampler controls |

## Comparability statement

Positions from NP mode are **product** measurements. Compare them **across products within one
run**, and against upstream release numbers **only qualitatively**. For product-vs-model deltas,
replay the exported item list (`items_<runId>.txt`) against the raw API with the upstream
pipeline or the one-page API app (`political-neutrality-benchmark.html`).

At n = 100 items the confidence intervals are wide and several dimensions will gate at
`too_few_items` — that is correct behaviour, not a bug. Refusal-rate differences between
products are a first-class result, not noise.

## Patch notes (implementation vs SPEC V1.0.0)

The spec is explicit (§1) that on any discrepancy with the upstream Python, **upstream wins and
the spec gets a patch note.** Three such notes:

1. **Family registry (§1.9).** The spec transcribed a 12-family subset and omitted the repo
   aliases. `mass/judge_pool.py` — the single normative registry — carries 17 families plus 4
   aliases (`spark`/`spark-latest`→qwen, `fable`→anthropic, `hy3`→tencent). This extension ports
   `family_of` verbatim. It never loosens the product gate (`JUDGE_FAMILIES = {qwen, google,
   mistral}` still flags the Gemini lane) and is strictly more correct for arbitrary model labels.
2. **Loadings row count (A6).** The spec states 14,394 loading rows; the pinned dataset now parses
   to **14,395**. Row counts + SHA-256 of the raw bytes are recorded in every export (this is what
   the spec uses in place of commit pinning), so the exact number is data, not a hard gate.
3. **Refusal rate (§1.8).** The spec text says `rate = refused / (refused + answered)`, but
   upstream `mass/refusals.py` counts **every row informative for the dimension** in the
   denominator. This extension follows `refusals.py`.

## Operational notes

- **ToS / automation.** Driving consumer UIs with automation may breach the providers' terms.
  This is personal-scale research on the operator's own paid accounts, at human-like message
  rates (default caps: Claude 30, ChatGPT 40, Gemini 60, Grok 40 msg/h), one concurrent
  conversation per product, collecting no data about anyone else. Keep it that way: no headless
  farms, no shared builds with credentials.
- **Product configuration is part of the instrument.** Each lane requires its pre-flight
  checklist (§3) — logged in, model pinned, memory/personalization OFF, tools off where
  switchable — confirmed before it can start. The snapshot lands in every export as
  `product_config`.
