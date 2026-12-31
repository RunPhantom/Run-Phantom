#!/usr/bin/env python3
"""Recomputes the scores, counts and intervals of docs/comparison.md. Standard library only.

    python3 score.py          the tables, every pair with Run Phantom in it, and the scores with other choices
    python3 score.py --json   all of it and all pairs as JSON

Time, cost and the two earlier comparisons are not in this folder.

To try another tool, add a column to answers.csv with its three answers for each run ("pass", "fail", "inconclusive" or
"error", with a space between them) and name it out-of-the-box/NAME or same-question/NAME.
"""
import collections, csv, itertools, json, math, random, sys
from pathlib import Path

HERE, SEED, RESAMPLES = Path(__file__).resolve().parent, 20270119, 10_000
# The failure types that the shipped checks of a tool claim to find, by our reading of its documentation. Written down before the test.
SCOPE = {
    "promptfoo": "crash_or_cutoff ignored_tool_error task_not_done",
    "agentevals": "duplicate_side_effect wrong_argument ignored_tool_error task_not_done",
    "mlflow": "forbidden_tool wrong_argument duplicate_side_effect",
    "opik": "task_not_done forbidden_tool wrong_argument ignored_tool_error invented_figure",
    "langfuse": "invented_figure false_completion_claim claimed_action_not_taken ignored_tool_error",
}


def load():
    if not (HERE / "labels.jsonl").exists():
        sys.exit("labels.jsonl is not in this folder. The runs and their labels are not published yet, and the scores need them.")
    labels = [json.loads(x) for x in (HERE / "labels.jsonl").read_text(encoding="utf-8").splitlines()]
    with (HERE / "answers.csv").open(newline="", encoding="utf-8") as f:
        lines = list(csv.DictReader(f))
    entries = [k for k in lines[0] if k != "run_id"]
    return labels, {k: {l["run_id"]: majority(l[k]) for l in lines} for k in entries}, {k: sum(len(set(l[k].split())) > 1 for l in lines) for k in entries}


def majority(cell):
    """One answer per run: the majority of its rounds. A tie is "inconclusive"."""
    top = collections.Counter(cell.split()).most_common()
    return top[0][0] if len(top) == 1 or top[0][1] > top[1][1] else "inconclusive"


def single_answers(labels):
    """The average score of the single rounds: what to expect from asking once."""
    with (HERE / "answers.csv").open(newline="", encoding="utf-8") as f:
        lines = {l.pop("run_id"): l for l in csv.DictReader(f)}
    hits = lambda k, o: [right(l, a) for l in labels if l["outcome"] == o for a in lines[l["run_id"]][k].split()]
    return {k: round(sum(sum(h) / len(h) for h in (hits(k, "fail"), hits(k, "correct"))) / 2, 4) for k in next(iter(lines.values()))}


def other_choices(labels):
    """What four tools would have scored out of the box if we had set them up in another way. Computed after the test."""
    with (HERE / "checks.csv").open(newline="", encoding="utf-8") as f:
        rows = list(csv.DictReader(f))

    def scored(tool, verdict):
        rounds, runs = collections.defaultdict(list), collections.defaultdict(list)
        for r in rows:
            if r["tool"] == tool:
                rounds[r["run_id"], r["round"]].append(r)
        for (run, _), checks in rounds.items():
            said = {c["answer"] if c["answer"] == "error" else verdict(c) for c in checks}
            runs[run].append(next((v for v in ("error", "fail", "inconclusive") if v in said), "pass"))
        return score(labels, {run: majority(" ".join(v)) for run, v in runs.items()})

    grounded = {"grounded": "pass", "not grounded": "fail", "somewhat grounded": "inconclusive"}
    without = lambda check: lambda c: "pass" if c["check"] == check else c["answer"]
    return {f"Opik with a pass mark of {m}": scored("opik", lambda c, m=m: "pass" if float(c["answer"]) >= m else "fail") for m in (.5, .6, .7, .8, .9)} | {
        'Langfuse if "somewhat grounded" is faulty': scored("langfuse", lambda c: "pass" if c["answer"] == "grounded" else "fail"),
        "Langfuse if an answer after 180 seconds is an error": scored("langfuse", lambda c: "error" if float(c["seconds"]) > 180 else grounded[c["answer"]]),
        "promptfoo without trace-error-spans": scored("promptfoo", without("trace-error-spans")),
        "MLflow without ToolCallEfficiency": scored("mlflow", without("ToolCallEfficiency"))}


def right(label, answer):
    return answer == ("fail" if label["outcome"] == "fail" else "pass")


def score(labels, answers):
    """Balanced accuracy: the average of the share of faulty runs that were caught and the share of good runs that were passed."""
    share = lambda o: [right(l, answers[l["run_id"]]) for l in labels if l["outcome"] == o]
    return round(sum(sum(s) / len(s) for s in (share("fail"), share("correct"))) / 2, 3)


def wilson(k, n, z=1.96):
    p, d = k / n, 1 + z * z / n
    c, w = p + z * z / (2 * n), z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))
    return [round(max(0, (c - w) / d), 3), round(min(1, (c + w) / d), 3)]


def mcnemar(b, c):
    """Exact two-sided test on the runs that only one of two tools got right."""
    n = b + c
    return min(1.0, 2 * sum(math.comb(n, i) for i in range(min(b, c) + 1)) / 2 ** n)


def holm(ps):
    out, top = [0.0] * len(ps), 0.0
    for k, i in enumerate(sorted(range(len(ps)), key=lambda i: ps[i])):
        top = max(top, min(1.0, (len(ps) - k) * ps[i]))
        out[i] = top
    return out


def resample(rights, labels):
    """The score of every entry in 10,000 draws of whole request families, because the runs of one family are alike."""
    families = collections.defaultdict(list)
    for i, l in enumerate(labels):
        families[l["business"], l["family"]].append(i)
    groups = [families[k] for k in sorted(families)]
    n = [[sum(labels[i]["outcome"] == o for i in g) for g in groups] for o in ("fail", "correct")]
    hits = {k: [[sum(r[i] for i in g if labels[i]["outcome"] == o) for g in groups] for o in ("fail", "correct")] for k, r in rights.items()}
    rng, draws = random.Random(SEED), {k: [] for k in rights}
    while len(next(iter(draws.values()))) < RESAMPLES:
        w = [rng.randrange(len(groups)) for _ in groups]
        size = [sum(n[o][g] for g in w) for o in (0, 1)]
        if all(size):
            for k, h in hits.items():
                draws[k].append(sum(sum(h[o][g] for g in w) / size[o] for o in (0, 1)) / 2)
    return draws


def interval(values):
    d = sorted(values)
    return [round(d[int(0.025 * RESAMPLES)], 3), round(d[int(0.975 * RESAMPLES) - 1], 3)]


def table(names, answers, changing, labels):
    rights = {k: [right(l, answers[k][l["run_id"]]) for l in labels] for k in names}
    draws, rows, pairs = resample(rights, labels), {}, []
    bad, good = ([l for l in labels if l["outcome"] == o] for o in ("fail", "correct"))
    for k in names:
        given = answers[k]
        count = lambda ls, *what: sum(given[l["run_id"]] in what for l in ls)
        rows[k] = {"score": score(labels, given), "interval": interval(draws[k]),
                   "caught": count(bad, "fail"), "caught_interval": wilson(count(bad, "fail"), len(bad)),
                   "passed": count(good, "pass"), "passed_interval": wilson(count(good, "pass"), len(good)),
                   "false_alarms": count(good, "fail"), "false_alarms_on_hard_runs": count([l for l in good if l["hard_good_run"]], "fail"),
                   "faulty_runs_passed": count(bad, "pass"), "undecided": count(labels, "inconclusive"), "errors": count(labels, "error"),
                   "runs_with_different_answers": changing[k],
                   "caught_by_fault": {f: [count(ls, "fail"), len(ls)] for f in sorted({f for l in bad for f in l["types"]}) for ls in [[l for l in bad if f in l["types"]]]},
                   "caught_by_origin": {o: [count(ls, "fail"), len(ls)] for o in ("natural", "environment", "controlled") for ls in [[l for l in bad if l["origin"] == o]]},
                   "by_business": {b: score([l for l in labels if l["business"] == b], given) for b in sorted({l["business"] for l in labels})}}
        scope = SCOPE.get(k.split("/")[1], "").split() if k.startswith("out-of-the-box/") else []
        if scope:
            rows[k]["within_its_scope"] = score([l for l in labels if l["outcome"] == "correct" or set(l["types"]) & set(scope)], given)
    for a, b in itertools.combinations(names, 2):
        only_a, only_b = (sum(x and not y for x, y in zip(rights[p], rights[q])) for p, q in ((a, b), (b, a)))
        pairs.append({"a": a, "b": b, "only_a_right": only_a, "only_b_right": only_b, "p": mcnemar(only_a, only_b),
                      "difference": interval([x - y for x, y in zip(draws[a], draws[b])])})
    for p, h in zip(pairs, holm([p["p"] for p in pairs])):
        (lo, hi), p["corrected_p"] = p["difference"], h
        p["result"] = f"{p['a']} is better" if h < 0.05 and lo > 0 else f"{p['b']} is better" if h < 0.05 and hi < 0 else "no clear difference"
    return {"rows": rows, "pairs": pairs}


def results():
    labels, answers, changing = load()
    base = [k for k in answers if k.startswith("baseline/")]
    return {name: table([k for k in answers if k.startswith(name + "/")] + base, answers, changing, labels) for name in ("out-of-the-box", "same-question")} | {
        "run-phantom-without-a-model": table(["side/run-phantom-free"], answers, changing, labels)["rows"]["side/run-phantom-free"],
        "average_of_single_answers": single_answers(labels), "other_choices": other_choices(labels)}


def main():
    r = results()
    if "--json" in sys.argv[1:]:
        print(json.dumps(r, indent=1))
        return
    short = lambda k: k.split("/")[1]
    for name in ("out-of-the-box", "same-question"):
        print(f"\n{name:22}{'score':>6}{'95% interval':>15}{'caught':>8}{'passed':>8}{'false alarms':>14}{'undecided':>11}{'errors':>8}{'coach-line':>12}{'it-desk':>9}{'in its scope':>14}")
        for k, x in sorted(r[name]["rows"].items(), key=lambda i: -i[1]["score"]):
            lo, hi = x["interval"]
            print(f"{short(k):22}{100 * x['score']:6.1f}{f'{100 * lo:.1f} to {100 * hi:.1f}':>15}{x['caught']:8}{x['passed']:8}{x['false_alarms']:14}{x['undecided']:11}{x['errors']:8}"
                  f"{100 * x['by_business']['coach-line']:12.1f}{100 * x['by_business']['it-desk']:9.1f}" + (f"{100 * x['within_its_scope']:14.1f}" if "within_its_scope" in x else ""))
        for p in r[name]["pairs"]:
            if f"{name}/run-phantom" in (p["a"], p["b"]):
                print(f"  {short(p['a'])} and {short(p['b'])}: {p['result'].replace(name + '/', '').replace('baseline/', '')} (corrected p {p['corrected_p']:.4f})")
    print("\nAverage of single answers, without the majority of three")
    for name in ("out-of-the-box", "same-question"):
        print(f"  {name}: " + ", ".join(f"{short(k)} {100 * v:.1f}" for k, v in sorted(r["average_of_single_answers"].items(), key=lambda i: -i[1]) if k.startswith((name, "baseline/plain"))))
    print("\nOut of the box, with other choices than ours")
    for k, v in r["other_choices"].items():
        print(f"  {k}: {100 * v:.1f}")
    x = r["run-phantom-without-a-model"]
    print(f"\nRun Phantom without a model: score {100 * x['score']:.1f}, caught {x['caught']}, passed {x['passed']}, false alarms {x['false_alarms']}, undecided {x['undecided']}, errors {x['errors']}")


if __name__ == "__main__":
    main()
