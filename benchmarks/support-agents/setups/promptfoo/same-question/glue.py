"""Test cases and verdict lines. `python3 glue.py` moves finished results from PART into OUT and prints how many runs are left."""
import json, os, sys, time
from pathlib import Path

sys.path[:0] = [str(Path(__file__).parents[3] / "shared")]
import render

(CORPUS, OUT, PART), REPEAT = map(Path, (os.environ["CORPUS"], os.environ["OUT"], os.environ["PART"])), int(os.environ["REPEAT"])


def lines(path):
    out = []
    for x in path.read_text().splitlines() if path.exists() else []:
        try: out.append(json.loads(x))
        except ValueError: pass  # a line that a stop cut off
    return out


def create_tests(config=None):
    left = sorted({p.stem for p in CORPUS.glob("*.json")} - {x["run_id"] for x in lines(OUT) if x["repeat"] == REPEAT})
    return [{"vars": {"run_id": i, "run": render.render(json.loads((CORPUS / f"{i}.json").read_text()))}} for i in left]


def verdict(x, ms):
    checks, row = (x.get("gradingResult") or {}).get("componentResults") or [], {"run_id": x["vars"]["run_id"], "repeat": REPEAT, "runtime_ms": ms, "failure_types": []}
    if len(checks) != 1 or (checks[0].get("metadata") or {}).get("graderError"): return row | {"verdict": "error", "reason": checks[0]["reason"] if checks else str(x.get("error"))}
    u = checks[0]["tokensUsed"]
    return row | {"verdict": "pass" if x["success"] else "fail", "reason": checks[0]["reason"], "cost_usd": (u["prompt"] * 0.10 - (u.get("completionDetails") or {}).get("cacheReadInputTokens", 0) * 0.09 + u["completion"] * 0.50) / 1e6}


if __name__ == "__main__":
    done = lines(PART)
    ms = round((time.time() - float(os.environ["START"])) * 1000 * min(4, len(done)) / len(done)) if done and "START" in os.environ else None
    with OUT.open("a") as f: f.write("".join(json.dumps(verdict(x, ms)) + "\n" for x in done))
    PART.unlink(missing_ok=True)
    print(len(create_tests()))
