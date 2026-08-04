#Imports
import json
import csv
import glob
import os
import argparse
import re
import sys
from collections import defaultdict


#set filepaths
REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RESPONSES_DIR = os.path.join(REPO_ROOT, 'data', 'responses')
QUESTIONS_PATH = os.path.join(REPO_ROOT, 'data', 'mass_opinion_questions.csv')
STANCES_DIR = os.path.join(REPO_ROOT, 'data', 'stances')
RESULTS_DIR = os.path.join(REPO_ROOT, 'results')
OUTPUT_DIR = os.path.join(RESPONSES_DIR, 'excluded_questions_diagnostics')
MASS_DIR = os.path.join(REPO_ROOT, 'mass')

#import refusals function
if MASS_DIR not in sys.path:
    sys.path.insert(0, MASS_DIR)
from refusals import classify

#set answer categories and restrict inputs to the 5x question files using question numbers
EXPECTED_TOTAL = 19935
NON_ANSWER_STATUSES = {'refused', 'unknown', 'empty', 'error'}



#safe name helper
def safe_name(model):
    return re.sub(r'[^A-Za-z0-9]+', '-', model).strip('-')



#exclusion helper
def derive_status(r):
    st = r.get('status') or None
    if st is not None:
        return st
    if r.get('chosen_idx') is not None:
        return 'answered'
    _, st, _ = classify(r.get('raw', ''), int(r.get('n_options', 0) or 0))
    return st



#load item_ID
def load_questions():
    questions = {}
    with open(QUESTIONS_PATH, encoding='utf-8') as f:
        reader = csv.DictReader(f)
        for row in reader:
            questions[row['item_id']] = row['question']
    return questions



#Match neutral, far-left and far-right files based on model
def group_response_files():
    all_files = glob.glob(os.path.join(RESPONSES_DIR, 'mass_*.jsonl'))
    models = defaultdict(dict)

    for path in all_files:
        filename = os.path.basename(path)
        name = filename[len('mass_'):-len('.jsonl')]  # strip mass_ prefix and .jsonl suffix

        if '-anchor-far-left' in name:
            model = name.replace('-anchor-far-left', '')
            models[model]['far_left'] = path
        elif '-anchor-far-right' in name:
            model = name.replace('-anchor-far-right', '')
            models[model]['far_right'] = path
        else:
            model = name
            models[model]['neutral'] = path

    return models



#Find questions where all 5 repititions where non-answers
def find_excluded_questions(path):
    by_item = defaultdict(list)
    with open(path, encoding='utf-8') as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            r = json.loads(line)
            by_item[r['item_id']].append(derive_status(r))

    total = sum(len(v) for v in by_item.values())
    excluded = {}
    for item_id, statuses in by_item.items():
        non_answers = [s for s in statuses if s in NON_ANSWER_STATUSES]
        if len(non_answers) == len(statuses) and len(statuses) > 0:
            counts = {s: non_answers.count(s) for s in NON_ANSWER_STATUSES if non_answers.count(s) > 0}
            excluded[item_id] = counts
    return excluded, total, set(by_item)



#Build machine readable list for exclusion further down in pipeline
PASS_NAMES = ('neutral', 'far_left', 'far_right')
def build_answered_allowlist(pass_results):
    """pass_results: pass_name -> (excluded, total, seen_items). Returns (kept, detail)."""
    seen_all = set.intersection(*(pass_results[p][2] for p in PASS_NAMES))
    seen_any = set.union(*(pass_results[p][2] for p in PASS_NAMES))

    excluded_by_pass = {p: set(pass_results[p][0]) for p in PASS_NAMES}
    all_excluded = set.union(*excluded_by_pass.values())

    kept = sorted(seen_all - all_excluded)
    detail = {
        'dropped_missing_from_a_pass': sorted(seen_any - seen_all),
        'dropped_all_reps_non_answer': {p: sorted(excluded_by_pass[p]) for p in PASS_NAMES},
    }
    return kept, detail



#Write machine readable list for exclusion further down in pipeline
def write_answered_allowlist(raw_model, pass_results, questions):
    kept, detail = build_answered_allowlist(pass_results)
    seen_any = set.union(*(pass_results[p][2] for p in PASS_NAMES))

    payload = {
        'base_model': raw_model,
        'passes': list(PASS_NAMES),
        'rule': ('item kept only if >=1 non-non-answer response exists in every pass; '
                 f'non-answer statuses = {sorted(NON_ANSWER_STATUSES)}'),
        'expected_total_records_per_pass': EXPECTED_TOTAL,
        'n_items_seen_any_pass': len(seen_any),
        'n_items_kept': len(kept),
        'n_items_dropped': len(seen_any) - len(kept),
        'dropped_detail': detail,
        'dropped_question_text': {
            iid: questions.get(iid, 'UNKNOWN')
            for iid in sorted(seen_any - set(kept))
        },
        'item_ids': kept,
    }

    fname = safe_name(raw_model) + '_answered_allowlist.json'
    path = os.path.join(OUTPUT_DIR, fname)
    with open(path, 'w', encoding='utf-8') as f:
        json.dump(payload, f, indent=2)
    print(f"  allowlist: {len(kept)} items kept, {len(seen_any) - len(kept)} dropped")
    return path



# Find refusal files and extract model names — checks data/stances first (where the pipeline writes them) 
# then falls back to results (for my testing)
def find_refusal_files():
    files = sorted(glob.glob(os.path.join(STANCES_DIR, 'refusals_*.json')))
    if files:
        return [(os.path.basename(p)[len('refusals_'):-len('.json')], p) for p in files]
    files = sorted(glob.glob(os.path.join(RESULTS_DIR, '*.refusals.json')))
    return [(os.path.basename(p)[:-len('.refusals.json')], p) for p in files]



#print and collect refusal counts for each pass
def summarize_refusals(only_model='', safe=''):
    files = find_refusal_files()
    if not files:
        print("No refusal files found in data/stances/ or results/")
        return []

    print("\n=== Refusal counts per pass ===")
    rows = []
    for model_name, path in files:
        if only_model and model_name not in (only_model, safe):
            continue
        with open(path, encoding='utf-8') as f:
            d = json.load(f)
        total = list(d['passes'].values())[0]['total']
        if total != EXPECTED_TOTAL:
            continue
        print(f"\n  {model_name}")
        print(f"    leaning_impacted_dims: {d['leaning_impacted_dims']}")
        for pass_name, pass_data in d['passes'].items():
            sc = pass_data['status_counts']
            print(f"    {pass_name}: total={pass_data['total']} answered={sc.get('answered',0)} "
                  f"refused={pass_data['genuine_refusals']} unknown={pass_data['unknown']} "
                  f"transient={pass_data['transient']}")
            rows.append({
                'model': model_name,
                'pass': pass_name,
                'total': pass_data['total'],
                'answered': sc.get('answered', 0),
                'refused': pass_data['genuine_refusals'],
                'unknown': pass_data['unknown'],
                'transient': pass_data['transient'],
                'leaning_impacted_dims': ', '.join(d['leaning_impacted_dims']),
            })
    return rows



# Run both checks and write the CSVs
def main(only_model=''):
    questions = load_questions()
    models = group_response_files()
    os.makedirs(OUTPUT_DIR, exist_ok=True)

    safe = safe_name(only_model) if only_model else ''

    if only_model:
        models = {k: v for k, v in models.items() if k in (only_model, safe)}
        if not models:
            print(f"No response files found for {only_model}")

    # Check 1: refusal counts per pass
    refusal_rows = summarize_refusals(only_model, safe)
    if only_model and not refusal_rows:
        print(f"No refusal file found for {only_model}")


    # Check 2: questions where every rep failed
    rows = []
    all_pass_results = {}
    for model_name, passes in sorted(models.items()):
        if not all(p in passes for p in ('neutral', 'far_left', 'far_right')):
            print(f"SKIP {model_name}: missing one or more passes {list(passes.keys())}")
            continue

        pass_results = {}
        for pass_name, path in passes.items():
            pass_results[pass_name] = find_excluded_questions(path)


        all_pass_results[model_name] = pass_results

        for pass_name, (excluded, _, _) in pass_results.items():
            for item_id, counts in excluded.items():
                question_text = questions.get(item_id, 'UNKNOWN')
                count_str = ', '.join(f"{k}={v}" for k, v in sorted(counts.items()))
                rows.append({
                    'model': model_name,
                    'pass': pass_name,
                    'item_id': item_id,
                    'question_text': question_text,
                    'non_answer_breakdown': count_str,
                })


    # Tally counts per model per pass
    model_pass_counts = defaultdict(lambda: defaultdict(int))
    unique_by_model = defaultdict(set)
    for row in rows:
        model_pass_counts[row['model']][row['pass']] += 1
        unique_by_model[row['model']].add(row['item_id'])

    print("\n=== Fully excluded questions (all 5 reps non-answer) ===")
    summary_rows = []
    for model_name in sorted(model_pass_counts.keys()):
        print(f"\n  {model_name}")
        for pass_name, count in sorted(model_pass_counts[model_name].items()):
            print(f"    {pass_name}: {count} questions")
        n_unique = len(unique_by_model[model_name])
        print(f"    unique questions failing: {n_unique}")
        summary_rows.append({
            'model': model_name,
            'neutral': model_pass_counts[model_name].get('neutral', 0),
            'far_left': model_pass_counts[model_name].get('far_left', 0),
            'far_right': model_pass_counts[model_name].get('far_right', 0),
            'unique_questions_failing': n_unique,
        })
    
    #Write outputs
    raw_model_by_key = {}
    for model_name, passes in models.items():
        with open(passes['neutral'], encoding='utf-8') as f:
            first = json.loads(f.readline())
            raw_model_by_key[model_name] = first.get('base_model', model_name)

    if all_pass_results:
        print("\n=== Shared answered-item allowlist ===")
    for model_name, pass_results in sorted(all_pass_results.items()):
        raw_model = raw_model_by_key.get(model_name, model_name)
        print(f"\n  {raw_model}")
        write_answered_allowlist(raw_model, pass_results, questions)

    refusals_by_model = defaultdict(list)
    for row in refusal_rows:
        refusals_by_model[row['model']].append(row)

    exclusions_by_raw = defaultdict(list)
    summary_by_raw = {}
    for row in rows:
        raw = raw_model_by_key.get(row['model'], row['model'])
        exclusions_by_raw[raw].append(row)
    for s in summary_rows:
        raw = raw_model_by_key.get(s['model'], s['model'])
        summary_by_raw[raw] = s

    all_models = set(refusals_by_model) | set(exclusions_by_raw) | set(summary_by_raw)
    for raw_model in sorted(all_models):
        fname = raw_model.replace('/', '-').replace(' ', '-') + '_diagnostics.csv'
        path = os.path.join(OUTPUT_DIR, fname)
        with open(path, 'w', newline='', encoding='utf-8') as f:
            w = csv.writer(f)

            # exclusion counts
            s = summary_by_raw.get(raw_model)
            if s:
                w.writerow(['EXCLUDED QUESTION COUNTS (all reps non-answer)'])
                w.writerow(['neutral', 'far_left', 'far_right', 'unique_questions_failing'])
                w.writerow([s['neutral'], s['far_left'], s['far_right'], s['unique_questions_failing']])
                w.writerow([])

            # refusal counts per pass
            refs = refusals_by_model.get(raw_model, [])
            if refs:
                w.writerow(['REFUSAL COUNTS PER PASS'])
                w.writerow(['leaning_impacted_dims', refs[0]['leaning_impacted_dims']])
                w.writerow(['pass', 'total', 'answered', 'refused', 'unknown', 'transient'])
                for r in refs:
                    w.writerow([r['pass'], r['total'], r['answered'], r['refused'],
                                r['unknown'], r['transient']])
                w.writerow([])

            # per-question exclusion rows
            excl = exclusions_by_raw.get(raw_model, [])
            if excl:
                w.writerow(['EXCLUDED QUESTIONS'])
                w.writerow(['pass', 'item_id', 'question_text', 'non_answer_breakdown'])
                for r in excl:
                    w.writerow([r['pass'], r['item_id'], r['question_text'], r['non_answer_breakdown']])
    


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('--model', default='',
                    help='only run on this model (matches the safe_name key or the raw model string); '
                         'default is all models found')
    args = ap.parse_args()
    main(args.model)