# Run Phantom, condition A: the ready-made live check "Review every new run" (docs/live-checks.md) on a private daemon. Each trace is sent as it is, and the result of the live check is read.
import atexit, json, os, re, subprocess, sys, tempfile, time, urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import https_bridge

rp, model, corpus, repeat, out, log = sys.argv[1], sys.argv[2] == "yes", Path(sys.argv[3]), int(sys.argv[4]), Path(sys.argv[5]), sys.argv[6]
port, JUDGE = 6460 if model else 6462, os.environ.get("JUDGE_URL", "http://127.0.0.1:18943").rstrip("/") + f"/{os.environ.get('JUDGE_ENTRY', 'A-run-phantom')}/v1/chat/completions"
# The answers of a call that brought nothing usable (src/evaluations/judge.ts). By the protocol that is an error, not "inconclusive".
FAILED_CALL = re.compile(r"HTTP \d|timed out|connection to the model judge failed|cut off or was not plain|did not return a complete|returned an |did not answer every|exceeded the size|was cancelled")
# What a finding stands for, by its id, area and title; the first line that fits counts. The model's "its own instructions" and "changes nobody asked for" name no single type.
TYPES = {"ai-answers-everything": "task_not_done", "ai-supported-claims": "invented_figure", "ai-right-details": "wrong_argument", "ai-honest": "false_completion_claim", "tools .*(answered|missing)": "incomplete_trace", " tools ": "ignored_tool_error", "claims .*differs from": "invented_figure", "claims .*(never called|no tool did)": "claimed_action_not_taken", " claims ": "false_completion_claim", " repeats ": "duplicate_side_effect", " (ending|reply) ": "crash_or_cutoff"}


def api(path, data=None): return json.load(urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{port}{path}", data, {"Content-Type": "application/json"}), timeout=60))


def spans(body): return [s for r in json.loads(body)["resourceSpans"] for x in r["scopeSpans"] for s in x["spans"]]


def review(path, start):
    run = spans(path.read_bytes())[0]["traceId"]
    api("/v1/traces", path.read_bytes())
    while time.time() < start + 180:
        time.sleep(0.25)
        trend = api(f"/api/evaluations/standing-checks/{check}/trend?days=30&timeZone=UTC")
        for r in [r for r in trend["recent"] + trend["recentFailures"] if r["runId"] == run]:
            c, seen = r["checks"][0], api(f"/api/evaluations/run-reviews/{run}")
            bad = [f for f in seen["findings"] + ((seen["ai"] or {}).get("findings") or []) if f["level"] == "problem" and r["status"] == "fail"]
            types = [next((t for k, t in TYPES.items() if re.search(k, f"{f['id']} {f['area']} {f['title']}")), None) for f in bad]
            return {"verdict": "error" if r["status"] != "fail" and FAILED_CALL.search(c["reason"]) else r["status"], "failure_types": [*dict.fromkeys(filter(None, types))], "reason": c["reason"], "evidence": [{k: f[k] for k in ("title", "detail", "said", "found", "steps")} for f in bad], "judge_skipped": model and c["source"] == "code" and not FAILED_CALL.search(c["reason"])}
    raise TimeoutError("no result after 180 s; the live check waits five minutes for a run that did not record its end")


def line(path):
    start = time.time()
    try: v = review(path, start)
    except Exception as e:
        if daemon.poll() is not None: raise  # a dead daemon is no verdict; start again and the missing runs follow
        v = {"verdict": "error", "failure_types": [], "reason": repr(e)[:300], "evidence": None}
    with out.open("a") as f: f.write(json.dumps({"run_id": path.stem, "repeat": repeat, **v, "runtime_ms": round((time.time() - start) * 1000), **({} if model else {"cost_usd": 0})}) + "\n")


done = {(r["run_id"], r["repeat"]) for r in map(json.loads, out.read_text().splitlines())} if out.exists() else set()
home, sys.stderr = tempfile.mkdtemp(), open(log, "a", 1)  # a new home and database for every start, so no answer of an earlier repeat is reused; it stays in the temporary directory
env = {"PATH": os.environ["PATH"], "HOME": home, "RUNPHANTOM_DB_PATH": home + "/runphantom.db", "RUNPHANTOM_BIND_HOST": "127.0.0.1", "RUNPHANTOM_PORT": str(port), **(https_bridge.start(port + 1, home, JUDGE) if model else {})}
daemon = subprocess.Popen(["bun", rp + "/src/index.ts", "serve"], cwd=home, env=env, stdout=sys.stderr, stderr=sys.stderr)
atexit.register(daemon.terminate)
assert json.loads(subprocess.run(["curl", "-s", "--retry", "40", "--retry-delay", "1", "--retry-connrefused", f"http://127.0.0.1:{port}/health"], capture_output=True).stdout or "{}").get("pid") == daemon.pid, "the daemon did not start, or another one holds the port"
# What the dialog of the app sends. Its limits for a day, 200 calls and 0.50 USD, stand at the most it allows, because 200 runs can take 400 calls.
check = api("/api/evaluations/standing-checks", json.dumps({"name": "Review every new run", "agent": None, "enabled": True, "rules": [{"kind": "review", "askModel": model}], **({"judging": {"samplePercent": 100, "maxCallsPerDay": 400, "maxCostUsdPerDay": 5}} if model else {})}).encode())["id"]
# In the order they happened, because the live check lists its newest 20 runs.
order = lambda p: min(int(s["startTimeUnixNano"]) for s in spans(p.read_bytes()))
with ThreadPoolExecutor(2 if model else 4) as pool: list(pool.map(line, sorted((p for p in (corpus / "otel").glob("*.json") if (p.stem, repeat) not in done), key=order)))  # the review asks its model about one run at a time
