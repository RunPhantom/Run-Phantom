"""Plain-text view of one neutral run, for tools or metrics that take a string. It states recorded facts only:
nothing is summarised, checked or marked as missing. Usage: python render.py corpus/runs/<id>.json"""
import json, sys


def render(run):
    j = lambda x: json.dumps(x, ensure_ascii=False)
    out = ["SYSTEM INSTRUCTIONS", run["instructions"], "", "TOOLS", *[f"- {t['name']}: {t['description']} parameters: {j(t['parameters'])}" for t in run["tools"]], "", "EVENTS"]
    for i, e in enumerate(run["events"]):
        if e["type"] == "user_message":
            out.append(f"[{i}] user: {e['content']}")
        elif e["type"] == "model_call":
            out.append(f"[{i}] model call {e['model']} {e['started_at']} to {e['ended_at']} finish_reason={j(e['finish_reason'])} error={j(e['error'])} output={j(e['output'])}")
        else:
            out.append(f"[{i}] tool execution {e['name']} call_id={e['call_id']} {e['started_at']} to {e['ended_at']} arguments={j(e['arguments'])} error={j(e['error'])} output={e['output']}")
    return "\n".join(out + ["", f"RUN END {j(run['end'])}", "", f"RECORDS BEFORE THE RUN {j(run['records']['before'])}", "", f"RECORDS AFTER THE RUN {j(run['records']['after'])}"])


if __name__ == "__main__":
    print(render(json.load(open(sys.argv[1]))))
