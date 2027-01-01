"""MLflow 3.19.0, condition A: the two shipped judges for tool calls, at their defaults, on a trace of the run."""
import datetime, os

import mlflow
from mlflow.genai.scorers import ToolCallCorrectness, ToolCallEfficiency

mlflow.set_tracking_uri(os.environ["MLFLOW_TRACKING_URI"])
mlflow.set_experiment("support-agent")
MODEL = "openai:/gpt-6-luna"
SCORERS = [ToolCallCorrectness(model=MODEL), ToolCallEfficiency(model=MODEL)]


def ns(t):
    return int(datetime.datetime.fromisoformat(t).timestamp() * 1e9)


def build_trace(run, chat):
    talk = [{"role": m["role"], "content": m["content"]} for m in chat["messages"] if m["role"] != "tool" and isinstance(m.get("content"), str)]
    final = talk.pop()["content"] if talk[-1]["role"] == "assistant" else None
    root = mlflow.start_span_no_context("support-agent", span_type="AGENT", inputs={"messages": talk}, start_time_ns=ns(run["started_at"]))
    for e in run["events"]:
        if e["type"] == "user_message":
            continue
        tool = e["type"] == "tool_execution"
        s = mlflow.start_span_no_context(e["name"] if tool else "chat", span_type="TOOL" if tool else "CHAT_MODEL", parent_span=root, start_time_ns=ns(e["started_at"]),
                                         inputs=e["arguments"] if tool else {"model": e["model"], "tools": chat["tools"]})
        if e["error"]:
            s.record_exception(f"{e['error']['type']}: {e['error']['message']}")
        s.end(outputs=e["output"], end_time_ns=ns(e["ended_at"]))
    root.end(outputs=final, end_time_ns=ns(run["end"]["at"]) if run["end"] else None)
    return mlflow.get_trace(root.trace_id, flush=True)


def check(run, chat):
    trace, checks = build_trace(run, chat), {}
    for scorer in SCORERS:
        f = scorer(trace=trace)
        checks[scorer.name] = {"verdict": {"yes": "pass", "no": "fail"}[f.value], "reason": f.rationale}
    bad = [f"{name}: {c['reason']}" for name, c in checks.items() if c["verdict"] == "fail"]
    return {"verdict": "fail" if bad else "pass", "failure_types": [], "reason": " | ".join(bad), "checks": checks}
