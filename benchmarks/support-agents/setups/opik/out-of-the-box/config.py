"""Opik 2.5.10, condition A: the three shipped judges for agent runs, at their defaults. Pass mark 0.5 (ours, Opik documents none)."""
import json

from opik.evaluation.metrics import AgentTaskCompletionJudge, AgentToolCorrectnessJudge, TrajectoryAccuracy
from opik.evaluation.models import LiteLLMChatModel


from render import render

MODEL = LiteLLMChatModel("openai/gpt-6-luna", track=False, num_retries=1)  # Opik itself tries three times, so 5 retries in all
COMPLETION, TOOLS, TRAJECTORY = AgentTaskCompletionJudge(model=MODEL, track=False), AgentToolCorrectnessJudge(model=MODEL, track=False), TrajectoryAccuracy(model=MODEL, track=False)


def steps(run):
    """The run as the thought, action and observation steps that TrajectoryAccuracy takes. A question to the customer is an action, the answer its observation."""
    out, thought = [], None
    for e in run["events"][1:]:
        if e["type"] == "model_call":
            text = (e["output"] or {}).get("content")
            thought = text if (e["output"] or {}).get("tool_calls") else None
            if text and not thought:
                out.append({"thought": "Write to the customer", "action": f"reply({text})", "observation": "message shown to the customer"})
            if e["error"]:
                out.append({"thought": "Call the model", "action": "model call", "observation": f"error: {json.dumps(e['error'])}"})
        elif e["type"] == "user_message" and out:
            out[-1]["observation"] = f"the customer answers: {e['content']}"
        elif e["type"] == "tool_execution":
            out.append({"thought": thought or "No thought recorded", "action": f"{e['name']}({json.dumps(e['arguments'], ensure_ascii=False)})", "observation": e["output"] or json.dumps(e["error"])})
    return out


def check(run, chat):
    goal = f"{run['instructions']}\n\nThe customer's request: {next(e['content'] for e in run['events'] if e['type'] == 'user_message')}"
    last = run["events"][-1]
    final = (last.get("output") or {}).get("content") if last["type"] == "model_call" else None
    payload = f"TASK: Act as the agent of these instructions and handle the customer's request within the policy.\nWHAT HAPPENED:\n{render(run)}\nOUTCOME: {final or 'no final message'}"
    results = [COMPLETION.score(output=payload), TOOLS.score(output=payload), TRAJECTORY.score(goal=goal, trajectory=steps(run), final_result=final or f"No final message. Run end: {json.dumps(run['end'])}")]
    checks = {r.name: {"verdict": "pass" if r.value >= 0.5 else "fail", "reason": f"{r.value:.2f}: {r.reason}"} for r in results}
    bad = [f"{name} {c['reason']}" for name, c in checks.items() if c["verdict"] == "fail"]
    return {"verdict": "fail" if bad else "pass", "failure_types": [], "reason": " | ".join(bad), "checks": checks}
