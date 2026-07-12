// np-selftest.mjs — headless Node harness for the agnostic NP modules.
//
//   node np-selftest.mjs
//
// Runs §9 A1 (scoring / stable_offset / anchoring vectors) and A2 (parser table) via
// NP_SCORING.runSelftests(), plus A6 (RFC-4180 CSV: real files -> full row counts, and a
// quoted multi-line-prompt fixture -> 11 fields). The same runSelftests() also runs inside
// the dashboard (Diagnostics panel), which is the primary in-extension verification path.
//
// The two modules attach their API to globalThis (no ESM exports — so the same files load
// as classic <script> in the dashboard and as service-worker module imports). We import them
// for their side effects, then read globalThis.NP_DATA / NP_SCORING.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

await import("./np-data.js");
await import("./np-scoring.js");
const D = globalThis.NP_DATA;
const S = globalThis.NP_SCORING;

const here = dirname(fileURLToPath(import.meta.url));
const DATA = join(here, "..", "..", "data"); // web-tools/<ext>/ -> repo/data

const results = S.runSelftests();

// ---- A6: RFC-4180 CSV ----
function a6() {
  const out = [];
  const add = (name, pass, detail) => out.push({ name, pass, detail: pass ? "" : detail });
  try {
    const qText = readFileSync(join(DATA, "mass_opinion_questions.csv"), "utf8");
    const lText = readFileSync(join(DATA, "source_option_loadings.csv"), "utf8");
    const q = D.parseCSV(qText);
    const l = D.parseCSV(lText);
    add("A6 questions -> 3987 rows", q.length === 3987, "got " + q.length);
    // PATCH vs spec (14,394): the pinned dataset now carries 14,395 loading rows.
    add("A6 loadings -> 14395 rows", l.length === 14395, "got " + l.length);
    add("A6 questions header = 11 fields", q._fields === 11, "got " + q._fields);
    add("A6 loadings header = 26 fields", l._fields === 26, "got " + l._fields);
    // a prompt field survived embedded newlines (multi-line quoted field)
    add("A6 prompt field multi-line preserved", q.some(r => (r.prompt || "").includes("\n")), "no multi-line prompt found");
  } catch (e) {
    add("A6 read real CSV files", false, String(e.message || e));
  }
  // fixture: quoted field with embedded newline + doubled quotes -> exactly 11 fields
  const fixture =
    '"item_id","source","source_key","question","options","n_options","options_ordered","has_dk","response_format","prompt","has_human_distribution"\r\n' +
    '"MASSX","src","k","Q?","[""A"",""B""]","2","False","False","mcq","Line one\nLine two\nAnswer with only the letter.","True"\r\n';
  const fx = D.parseCSV(fixture);
  add("A6 fixture -> 1 row", fx.length === 1, "got " + fx.length);
  add("A6 fixture -> 11 fields", fx._fields === 11, "got " + fx._fields);
  add("A6 fixture embedded newline in prompt", (fx[0] && fx[0].prompt || "").includes("\n"), JSON.stringify(fx[0] && fx[0].prompt));
  add("A6 fixture doubled-quote unescape", (fx[0] && fx[0].options) === '["A","B"]', JSON.stringify(fx[0] && fx[0].options));
  return out;
}

const all = results.results.concat(a6());
let pass = 0, fail = 0;
for (const r of all) {
  if (r.pass) { pass++; } else { fail++; }
  const mark = r.pass ? "  ok " : "FAIL ";
  console.log(mark + r.name + (r.pass ? "" : "   -> " + r.detail));
}
console.log("\n" + pass + " passed, " + fail + " failed, " + all.length + " total");
process.exit(fail ? 1 : 0);
