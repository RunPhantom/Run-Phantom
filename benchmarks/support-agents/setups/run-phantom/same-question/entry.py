# Run Phantom, condition B: one model check with shared/judge_prompt.txt, unchanged, as its general rubric (docs/evaluation-judges.md). Every run is a case that a private daemon grades as an experiment.
import json, os, random, re, socket, subprocess, sys, tempfile, time, urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

rp, corpus, repeat, out, log = sys.argv[1], Path(sys.argv[2]), int(sys.argv[3]), Path(sys.argv[4]), sys.argv[5]
JUDGE = os.environ.get("JUDGE_URL", "http://127.0.0.1:18943").rstrip("/") + f"/{os.environ.get('JUDGE_ENTRY', 'B-run-phantom')}/v1/chat/completions"
MODEL = "gpt-6-luna"
CHECK = {"kind": "rubric", "provider": "local", "model": MODEL, "rubric": (Path(__file__).resolve().parents[3] / "shared/judge_prompt.txt").read_text().strip(), "threshold": 1, "evidence": {"toolPath": True, "toolResults": True}}
AGAIN = re.compile(r"HTTP (429|5\d\d)|Nothing answers|timed out|connection to the model judge failed")


def http(path, data=None, method=None):
    raw = urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{port}{path}", json.dumps(data).encode() if data is not None else None, {"Content-Type": "application/json"}, method=method), timeout=60).read()
    return json.loads(raw) if raw else None


def attrs(d): return [{"key": k, "value": {"stringValue": v}} for k, v in d.items()]


def only(a, b): return {k: [r for r in v if r not in b.get(k, [])] if isinstance(v, list) else v for k, v in a.items() if v != b.get(k)}


def grade(path, deadline):
    run, trace = json.loads((corpus / "runs" / path.name).read_text()), json.loads(path.read_text())
    spans = [s for r in trace["resourceSpans"] for x in r["scopeSpans"] for s in x["spans"]]
    # A check reads tool steps only, so the records before and after are shown as one more tool step at the end. Run Phantom takes no result over 16 KB; then only changed rows are sent.
    old, new = run["records"]["before"], run["records"]["after"]
    records = {"before_the_run": old, "after_the_run": new}
    if len(json.dumps(records)) > 15_000: records = {"note": "unchanged rows are left out", "before_the_run": only(old, new), "after_the_run": only(new, old)}
    for s in spans:
        if s["name"] == "read_records": s |= {"startTimeUnixNano": s["endTimeUnixNano"], "attributes": attrs({"gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "read_records", "gen_ai.tool.call.arguments": "{}", "gen_ai.tool.call.result": json.dumps(records)})}
    http("/v1/traces", trace)
    data = http("/api/evaluations/datasets", {"name": path.stem, "cases": [{"name": path.stem, "sourceRunId": spans[0]["traceId"], "rules": [CHECK]}]})
    for attempt in range(6):
        e = http("/api/evaluations/experiments", {"datasetId": data["datasetId"], "name": path.stem, "assignments": [{"caseId": data["cases"][0]["id"], "runId": spans[0]["traceId"]}], "judgeConsent": {"maxCalls": 1, "maxCostUsd": 1}})
        while e["status"] in ("queued", "running"):
            if time.time() > deadline: raise TimeoutError("no result after 180 s")
            time.sleep(0.2); e = http("/api/evaluations/experiments/" + e["id"])
        check = e["results"][0]["checks"][0]
        if check.get("requirements") or not AGAIN.search(check["reason"]): break
        if attempt < 5: time.sleep(2 ** attempt)
    http("/api/evaluations/datasets/" + data["datasetId"], method="DELETE")
    return check


def line(path):
    start = time.time()
    try:
        c = grade(path, start + 180)
        answers = c.get("requirements") or []
        # Asked, and no usable answer: an error by the protocol. Not asked: Run Phantom's own refusal, "inconclusive".
        failed = not answers and (c.get("sent") or AGAIN.search(c["reason"]))
        row = {"verdict": "error" if failed else c["status"], "failure_types": [], "reason": " ".join([c["reason"], *(a.get("note") or "" for a in answers)]), "evidence": {"notes": answers, "steps": c["spanIds"]}, **({} if failed else {"judge_skipped": not answers})}
    except Exception as e:
        if daemon.poll() is not None: raise  # a dead daemon is no verdict; start again and the missing runs follow
        row = {"verdict": "error", "failure_types": [], "reason": repr(e)[:300], "evidence": None}
    with out.open("a") as f: f.write(json.dumps({"run_id": path.stem, "repeat": repeat, **row, "runtime_ms": round((time.time() - start) * 1000)}) + "\n")


done = {(r["run_id"], r["repeat"]) for r in map(json.loads, out.read_text().splitlines())} if out.exists() else set()
for port in random.sample(range(6460, 6481), 21):
    with socket.socket() as s:
        if s.connect_ex(("127.0.0.1", port)): break
home, logfile = tempfile.mkdtemp(), open(log, "a")  # a new home and database for every start; it stays in the temporary directory
sys.stderr = logfile
# The documented way to another address: a judge on this machine (docs/evaluation-judges.md, "Use a local model"). It points to the proxy.
os.mkdir(home + "/.runphantom", 0o700)
with open(os.open(home + "/.runphantom/local-judge.json", os.O_WRONLY | os.O_CREAT, 0o600), "w") as f: json.dump({"version": 1, "enabled": True, "url": JUDGE, "model": MODEL, "maximumOutputTokens": 8192}, f)
env = {"PATH": os.environ["PATH"], "HOME": home, "RUNPHANTOM_DB_PATH": home + "/runphantom.db", "RUNPHANTOM_BIND_HOST": "127.0.0.1", "RUNPHANTOM_PORT": str(port)}
daemon = subprocess.Popen(["bun", rp + "/src/index.ts", "serve"], cwd=home, env=env, stdout=logfile, stderr=logfile)
try:
    for _ in range(60):
        try:
            if http("/health").get("pid") == daemon.pid: break  # another daemon on this port must not answer for ours
        except OSError: pass
        time.sleep(0.5)
    else: raise SystemExit("the daemon did not start")
    with ThreadPoolExecutor(2) as pool:  # Run Phantom grades at most two experiments at once
        list(pool.map(line, [p for p in sorted((corpus / "otel").glob("*.json")) if (p.stem, repeat) not in done]))
finally:
    daemon.terminate(); daemon.wait(20)
