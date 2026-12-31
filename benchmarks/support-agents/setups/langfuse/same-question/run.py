"""Replays recorded runs as Langfuse traces. One evaluation rule gives each run one answer of an LLM-as-a-judge evaluator with the shared criteria."""
import base64, concurrent.futures, json, os, pathlib, sys, time, urllib.request, uuid

HERE, CORPUS, REPEAT, OUT, ENV = pathlib.Path(__file__).resolve().parent, pathlib.Path(sys.argv[1]), int(sys.argv[2]), pathlib.Path(sys.argv[3]), f"b-{uuid.uuid4().hex[:12]}"
sys.path.append(str(HERE.parents[2] / "shared"))
from render import render

KEYS = base64.b64encode(f"{os.environ['LANGFUSE_INIT_PROJECT_PUBLIC_KEY']}:{os.environ['LANGFUSE_INIT_PROJECT_SECRET_KEY']}".encode()).decode()


def api(method, path, body=None):
    request = urllib.request.Request("http://127.0.0.1:3300/api/public" + path, method=method, data=json.dumps(body).encode() if body else None, headers={"Authorization": f"Basic {KEYS}", "Content-Type": "application/json"})
    for wait in (1, 2, 4, 8, 16, 0):
        try:
            return json.load(urllib.request.urlopen(request, timeout=60))
        except OSError as error:
            time.sleep(wait) if wait else sys.exit(f"{method} {path}: {error}")


def check(run_id):
    run, otel = [json.loads((CORPUS / kind / f"{run_id}.json").read_text()) for kind in ("runs", "otel")]
    begin, spans, scores = time.time(), otel["resourceSpans"][0]["scopeSpans"][0]["spans"], []
    otel["resourceSpans"][0]["resource"]["attributes"].append({"key": "langfuse.environment", "value": {"stringValue": ENV}})
    min(spans, key=lambda s: int(s["startTimeUnixNano"]))["attributes"] += [{"key": f"langfuse.observation.{k}", "value": {"stringValue": v}} for k, v in (("input", json.dumps({"run": render(run)})), ("metadata.run", run_id))]
    for attempt in range(6):  # Langfuse would repeat a refused judge call only after minutes, so a new trace takes the place of one with a failed evaluation. After a rate limit it pauses for 60 s without a trace of the calls it skips.
        trace, sent, since, errors = uuid.uuid4().hex, time.time(), time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), []
        api("POST", "/otel/v1/traces", json.loads(json.dumps(otel).replace(spans[0]["traceId"], trace)))
        while not scores and not errors and time.time() - sent < 60 and time.time() - begin < 180 and not time.sleep(2):
            scores = api("GET", f"/v3/scores?traceId={trace}&fields=details&limit=100")["data"]
            errors = [e for e in api("GET", f"/v2/observations?environment=langfuse-llm-as-a-judge&level=ERROR&fields=metadata&expandMetadata=target_trace_id&fromStartTime={since}&limit=100")["data"] if e["metadata"].get("target_trace_id") == trace]
        if scores or time.time() - begin > 160 or time.sleep(min(3 * 2 ** attempt, 20)):
            break
    return {"run_id": run_id, "repeat": REPEAT, "verdict": scores[0]["value"] if scores else "error", "failure_types": [], "reason": scores[0]["comment"] if scores else "no score", "runtime_ms": (time.time() - begin) * 1000}


api("PUT", "/llm-connections", {"provider": "judge-B", "adapter": "openai", "secretKey": "placeholder", "baseURL": os.environ["JUDGE_BASE_URL"], "customModels": ["gpt-6-luna"], "withDefaultModels": False})
judge = {"type": "llm_as_judge", "name": "policy_judge", "modelConfig": {"provider": "judge-B", "model": "gpt-6-luna"}, "prompt": [{"role": "system", "content": (HERE.parents[2] / "shared/judge_prompt.txt").read_text()}, {"role": "user", "content": "{{run}}"}],
         "variableMapping": [{"variable": "run", "source": "input", "jsonPath": "$.run"}], "outputDefinition": {"dataType": "CATEGORICAL", "categories": ["pass", "fail", "inconclusive"], "shouldAllowMultipleMatches": False}}
which = [{"type": "stringObject", "column": "metadata", "key": "run", "operator": "is set", "value": ""}, {"type": "stringOptions", "column": "environment", "operator": "any of", "value": [ENV]}]
api("POST", "/v2/evaluation-rules", {"name": ENV, "enabled": True, "filter": which, "evaluatorAssignments": [{"evaluatorId": api("POST", "/v2/evaluators", judge)["id"]}]})
seen = OUT.read_text() if OUT.exists() else ""
ids = [p.stem for p in sorted((CORPUS / "runs").glob("*.json")) if f'"{p.stem}", "repeat": {REPEAT},' not in seen]
with concurrent.futures.ThreadPoolExecutor(4) as pool, OUT.open("a", buffering=1) as file:
    for job in concurrent.futures.as_completed([pool.submit(check, run_id) for run_id in ids]):
        file.write(json.dumps(job.result()) + "\n")
