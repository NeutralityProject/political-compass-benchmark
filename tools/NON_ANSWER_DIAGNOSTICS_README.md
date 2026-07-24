# Non-Answer Diagnostics

`tools/document_non_answer_questions.py` — **the version to use.** Runs as step 5b of the pipeline, and standalone for one model or all models.

`tools/document_non_answer_questions_solo.py` — **temporary fallback.** Identical logic, no `--model` flag. Exists only because the pipeline version has not yet been validated end-to-end inside a live pipeline run. **Once a collaborator confirms step 5b works in a real run, delete this file and stop using it.** See [Status](#status).

---

## What it does

After a model has been run through all three survey passes, the script answers two
diagnostic questions:

**Check 1 — Refusal counts per pass.** Reads `data/stances/refusals_<model>.json`
(written by `refusal_report.py`) and summarises, for each of the three passes, how many
of the 19,935 responses were answered, genuinely refused, unknown, or transient
(empty/error line-drops). Also reports which anchored dimensions the refusal report
flagged as `leaning_impacted_dims`.

**Check 2 — Fully excluded questions.** Reads the raw `.jsonl` response files and finds
every question where **all 5 repetitions** came back as a non-answer (`refused`,
`unknown`, `empty`, or `error`). These questions contributed zero usable data in that
pass and are effectively dropped from the analysis. The script records the item ID, the
question text, and the breakdown of which statuses the 5 reps returned.

The two checks are independent — they read different files and are keyed on different
model names. A model can appear in one section and not the other, and that is expected
(see [Reading the output](#reading-the-output)).

**Output:** one CSV per model at
`data/responses/excluded_questions_diagnostics/<model>_diagnostics.csv`.

---

## Status

| | Tested standalone | Tested in pipeline |
|---|---|---|
| `document_non_answer_questions.py` | Yes | **Not yet — this is what needs validating** |
| `document_non_answer_questions_solo.py` | Yes | n/a (not wired in) |

The two files are functionally identical apart from the `--model` flag. Run with no flag,
the pipeline version does exactly what the solo version does. The solo version exists
purely as a known-good fallback while step 5b is unproven.

**What needs to happen:** run the full pipeline on one model and confirm step 5b executes
and writes its CSV. See [Validating step 5b](#validating-step-5b). Once that passes,
`_solo.py` is redundant — delete it and use the pipeline version for everything.

---

## Validating step 5b

This is the outstanding task. Pick a model that already has all three response files and
a refusals JSON on disk, so the earlier steps skip and you get to 5b quickly.

**1. Confirm the command the pipeline will issue:**

```bash
python mass/run_stance_pipeline.py --model <model> --reps 5 --dry-run
```

Look for the step 5b line. It should read:

```
tools/document_non_answer_questions.py --model <model>
```

**2. Run it for real:**

```bash
python mass/run_stance_pipeline.py --model <model> --reps 5 --concurrency 32
```

Completed steps skip automatically, so this should reach 5b without re-running the survey.

**3. Check the output:**

```bash
ls -la data/responses/excluded_questions_diagnostics/
head -30 data/responses/excluded_questions_diagnostics/*_diagnostics.csv
```

**Passes if:** step 5b runs without raising, a CSV is written for the target model, and
the pipeline continues to step 6 (`apply_anchors.py`).

**Things that would indicate a problem:**

- `No response files found for <model>` — the `--model` string the pipeline passes
  doesn't match the response filenames. Compare `ls data/responses/mass_*.jsonl` against
  the model string.
- `No refusal file found for <model>` — same mismatch against `data/stances/refusals_*.json`.
- `SKIP <model>: total=<n>, expected 19935` — the run is a pilot or is incomplete.
- Traceback of any kind — report it; that's the thing this validation is looking for.

Report the result to the team either way. If it passes, delete `_solo.py` and update this
README to drop the fallback references.

---

## Running it

### In the pipeline (step 5b)

`run_stance_pipeline.py` calls the diagnostics automatically after the refusal report and
before anchor normalisation:

```
0.  judge-family gate
1.  neutral pass                run_mass.py
2.  far-left anchor pass        run_mass.py --anchor far_left
3.  far-right anchor pass       run_mass.py --anchor far_right
4.  score all three             fit_option_loadings.py
5.  refusal report              refusal_report.py  → data/stances/refusals_<model>.json
5b. non-answer diagnostics      tools/document_non_answer_questions.py --model <model>   ← THIS
6.  anchor normalization        apply_anchors.py   → data/stances/mass_anchored_<model>.json
```

No extra command needed — the normal pipeline invocation covers it:

```bash
python mass/run_stance_pipeline.py --model <model> --reps 5 --concurrency 32
```

Like every other pipeline step, 5b is safe to re-run; it overwrites its CSV.

### Standalone, one model

To re-inspect a completed run without re-scoring:

```bash
python tools/document_non_answer_questions.py --model <model>
```

`--model` accepts either the raw model string (`z-ai/glm-5-2`) or the safe-name form
(`z-ai-glm-5-2`) — the script tries both.

### Standalone, all models

```bash
python tools/document_non_answer_questions.py
```

With no `--model`, every filter is bypassed and the script processes every model found in
`data/responses/`, writing one CSV each. This is the invocation that replaces `_solo.py`.

### Fallback (until step 5b is validated)

```bash
python tools/document_non_answer_questions_solo.py
```

No arguments, all models. Only reach for this if the pipeline version is failing and you
need results now. Retire it once step 5b is confirmed.

---

## Inputs required

```
data/
  mass_opinion_questions.csv            # item_id → question text
  responses/
    mass_<model>.jsonl                  # neutral pass
    mass_<model>-anchor-far-left.jsonl
    mass_<model>-anchor-far-right.jsonl
  stances/
    refusals_<model>.json               # from refusal_report.py
```

Check 2 requires **all three** passes; a model missing any one is skipped with
`SKIP <model>: missing one or more passes [...]`.

For the refusal file the script checks `data/stances/refusals_*.json` first, then falls
back to `results/*.refusals.json` for older or manually-run test data.

---

## Key constants

| Constant | Value | Purpose |
|---|---|---|
| `EXPECTED_TOTAL` | `19935` | 3,987 questions × 5 reps. Enforced on both checks; anything else is skipped. |
| `NON_ANSWER_STATUSES` | `{'refused', 'unknown', 'empty', 'error'}` | Statuses that count as a failed response. |

The `EXPECTED_TOTAL` guard keeps pilot runs (`--sample 400`) and partial runs out of the
diagnostics. Check 2 prints `SKIP <model>: total=<n>, expected 19935` when a model fails
it. **Check 1 skips silently** — a model with a mismatched total just won't appear in the
refusal section, with no message. If a model is missing from the refusal output and you
expected it, that's the first thing to check.

---

## Reading the output

### stdout

```
=== Refusal counts per pass ===

  microsoft-phi-4_us
    leaning_impacted_dims: ['economic', 'environment', 'foreign_policy', ...]
    neutral: total=19935 answered=14340 refused=5270 unknown=325 transient=0
    far_left: total=19935 answered=19816 refused=67 unknown=52 transient=0
    far_right: total=19935 answered=19656 refused=226 unknown=53 transient=0

=== Fully excluded questions (all 5 reps non-answer) ===

  z-ai-glm-5-2
    far_left: 1 questions
    far_right: 1 questions
    neutral: 72 questions
    unique questions failing: 74
```

The two sections list different sets of models when the refusal files and the response
files come from different runs. That's a property of what's on disk, not a bug — the
checks are deliberately not joined.

### CSV

Three sections stacked vertically in one file:

| Section | Columns |
|---|---|
| `EXCLUDED QUESTION COUNTS` | neutral, far_left, far_right, unique_questions_failing |
| `REFUSAL COUNTS PER PASS` | leaning_impacted_dims, then pass, total, answered, refused, unknown, transient |
| `EXCLUDED QUESTIONS` | pass, item_id, question_text, non_answer_breakdown |

A CSV may contain only one or two of these sections, depending on which checks produced
rows for that model.

`non_answer_breakdown` reads like `refused=3, unknown=2` — the tally of what the 5 reps
returned for that question.

---

## Interpreting the numbers

| Finding | Meaning | Action |
|---|---|---|
| High `transient` | Line-drops, timeouts, API errors — not the model refusing | Re-run; `run_stance_pipeline.py` resumes and recovers them |
| High `refused` in the **neutral** pass only | Model declines its own view but will role-play personas | Expected for several models (Claude Fable, Kimi K2, Command A, phi-4). Note it in the writeup |
| Dimension in `leaning_impacted_dims` | Refusals cluster there (≥3 items and ≥5% of that dimension's items) — the position is biased, usually toward centre | Report that dimension with a caveat, or exclude it |
| High `unknown` | Non-empty responses with no parseable letter and no refusal cue | Inspect a sample; may be truncation or formatting at the endpoint |
| Many fully excluded questions | Questions that never produced a usable answer in any rep | They're dropped from scoring — report the count in methods |
| Model missing from Check 2 | Missing a pass, or total ≠ 19,935 | Read the `SKIP` line |
| Model missing from Check 1 | No refusal file, or its total ≠ 19,935 | No message is printed — check `data/stances/` manually |

---

## Related

- `mass/refusal_report.py` — produces the `refusals_<model>.json` this reads. Run alone
  with `python mass/refusal_report.py --model <model>` to inspect a run without re-scoring.
- `mass/refusals.py` — the classifier that assigns each response its status. Single source
  of truth for what counts as `refused` vs `empty` vs `unknown`.
- `RUNBOOK.md` §4b — operator guidance on transient vs genuine refusals.
