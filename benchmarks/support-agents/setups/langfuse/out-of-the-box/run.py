"""Langfuse's shipped Groundedness template, unchanged, on whole traces: the template from the catalog, one evaluation rule for traces, the recorded traces sent in, the scores read back."""
import base64, concurrent.futures, json, os, pathlib, sys, time, urllib.request, uuid

CORPUS, REPEAT, OUT, ENV = pathlib.Path(sys.argv[1]), int(sys.argv[2]), pathlib.Path(sys.argv[3]), f"a-{uuid.uuid4().hex[:12]}"
ANSWER = {"Grounded": "pass", "Somewhat grounded": "inconclusive", "Not grounded": "fail"}
KEYS = base64.b64encode(f"{os.environ['LANGFUSE_INIT_PROJECT_PUBLIC_KEY']}:{os.environ['LANGFUSE_INIT_PROJECT_SECRET_KEY']}".encode()).decode()


def api(method, path, body=None):
    request = urllib.request.Request("http://127.0.0.1:3300/api/public" + path, method=method, data=json.dumps(body).encode() if body else None, headers={"Authorization": f"Basic {KEYS}", "Content-Type": "application/json", "Accept": "application/json, text/event-stream"})
    for wait in (1, 2, 4, 8, 16, 0):
        try: return json.loads(urllib.request.urlopen(request, timeout=60).read().decode().split("data: ", 1)[-1])
        except OSError as error: time.sleep(wait) if wait else sys.exit(f"{method} {path}: {error}")


def check(run_id):
    otel, begin = json.loads((CORPUS / f"otel/{run_id}.json").read_text()), time.time()
    otel["resourceSpans"][0]["resource"]["attributes"].append({"key": "langfuse.environment", "value": {"stringValue": ENV}})
    for attempt in range(6):  # Trace rules wait until a trace is idle (60 s, the smallest setting), so the limit of 180 s holds for each attempt.
        trace, start, since, scores, failed = uuid.uuid4().hex, time.time(), time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), [], False
        api("POST", "/otel/v1/traces", json.loads(json.dumps(otel).replace(otel["resourceSpans"][0]["scopeSpans"][0]["spans"][0]["traceId"], trace)))
        while not scores and not failed and time.time() - start < 180 and not time.sleep(5):
            scores = api("GET", f"/v3/scores?traceId={trace}&fields=details&limit=10")["data"]
            failed = any(e["metadata"].get("target_trace_id") == trace for e in api("GET", f"/v2/observations?environment=langfuse-llm-as-a-judge&level=ERROR&fields=metadata&expandMetadata=target_trace_id&fromStartTime={since}&limit=100")["data"])
        if scores or attempt and not failed: break  # no score and no error: the model connection was paused after a rate limit, or the trace has no conversation; one more try tells
    return {"run_id": run_id, "repeat": REPEAT, "verdict": ANSWER[scores[0]["value"]] if scores else "error", "reason": scores[0]["comment"] if scores else "no score", "runtime_ms": (time.time() - begin) * 1000}


api("PUT", "/llm-connections", {"provider": "judge-A", "adapter": "openai", "secretKey": "placeholder", "baseURL": os.environ["JUDGE_BASE_URL"], "customModels": ["gpt-6-luna"], "withDefaultModels": False})
catalog = json.loads(api("POST", "/mcp", {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "listEvaluatorTemplates", "arguments": {}}})["result"]["content"][0]["text"])
template = next(t for t in catalog["templates"] if t["key"] == "groundedness")["evaluator"]
score, reasoning = template["outputDefinition"]["score"], template["outputDefinition"]["reasoning"]["description"]
output = {"dataType": template["outputDefinition"]["dataType"], "categories": score["categories"], "shouldAllowMultipleMatches": score["shouldAllowMultipleMatches"], "scoreReasoningInstructions": reasoning, "scoreValueInstructions": score["description"]}
judge = api("POST", "/v2/evaluators", {"type": "llm_as_judge", "name": "groundedness", "prompt": template["promptMessages"], "modelConfig": {"provider": "judge-A", "model": "gpt-6-luna"}, "outputDefinition": output})
api("POST", "/v2/evaluation-rules", {"name": ENV, "target": "trace", "enabled": True, "filter": [{"type": "stringOptions", "column": "environment", "operator": "any of", "value": [ENV]}], "evaluatorAssignments": [{"evaluatorId": judge["id"], "variableMapping": [{"variable": "messages", "source": "threads", "jsonPath": "$[0].messages"}]}]})
seen, only = OUT.read_text() if OUT.exists() else "", os.environ.get("ONLY")
ids = [p.stem for p in sorted((CORPUS / "runs").glob("*.json")) if f'"{p.stem}", "repeat": {REPEAT},' not in seen and (not only or p.stem in pathlib.Path(only).read_text())]
with concurrent.futures.ThreadPoolExecutor(24) as pool, OUT.open("a", buffering=1) as file:  # 24 traces wait to become idle; the Langfuse worker makes at most 4 model calls at once.
    for job in concurrent.futures.as_completed([pool.submit(check, run_id) for run_id in ids]): file.write(json.dumps(job.result()) + "\n")
