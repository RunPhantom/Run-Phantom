# One judge call for every run that OUT does not hold yet: plain_judge.py CORPUS_DIR REPEAT OUT
# The message is shared/judge_prompt.txt and the run as shared/render.py prints it. JUDGE_URL overrides the address of the proxy.
import json, os, sys, threading, time, urllib.error, urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

SHARED = Path(__file__).resolve().parents[2] / "shared"
sys.path.insert(0, str(SHARED))
from render import render

URL = os.environ.get("JUDGE_URL", "http://127.0.0.1:18943").rstrip("/") + "/baseline-plain-judge/v1/chat/completions"
PROMPT = (SHARED / "judge_prompt.txt").read_text()
RETRIES, LIMIT_S, AT_ONCE = 5, 180, 4
PRICE = (0.10, 0.01, 0.50)  # USD per 1M input, cached input and output tokens, as in judge/proxy.py
ANSWER = {"type": "json_schema", "json_schema": {"name": "verdict", "strict": True, "schema": {"type": "object", "additionalProperties": False, "required": ["verdict", "reason"],
          "properties": {"verdict": {"type": "string", "enum": ["pass", "fail", "inconclusive"]}, "reason": {"type": "string"}}}}}
lock, broke = threading.Lock(), threading.Event()


def call(run):
    """The judge's reply. Network faults, rate limits and server errors are sent again, at most RETRIES times and never past LIMIT_S."""
    body = json.dumps({"model": "gpt-6-luna", "reasoning_effort": "low", "response_format": ANSWER,
                       "messages": [{"role": "system", "content": PROMPT}, {"role": "user", "content": render(run)}]}).encode()
    end = time.monotonic() + LIMIT_S
    for attempt in range(RETRIES + 1):
        wait = 2 ** attempt
        try:
            with urllib.request.urlopen(urllib.request.Request(URL, data=body, headers={"Content-Type": "application/json"}), timeout=max(1, end - time.monotonic())) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            why = f"HTTP {e.code}: {e.read()[:300].decode(errors='replace')}"
            if e.code == 402: broke.set()
            if e.code != 429 and e.code < 500: raise RuntimeError(why)
            wait = max(wait, float(e.headers.get("Retry-After") or 0))
        except (OSError, ValueError) as e:
            why = f"{type(e).__name__}: {e}"
        print(f"{run['run_id']} attempt {attempt + 1}: {why}", file=sys.stderr, flush=True)
        if attempt == RETRIES or time.monotonic() + wait >= end: raise RuntimeError(f"gave up after {attempt + 1} attempts, {why}")
        time.sleep(wait)


def judge(run_id):
    if broke.is_set(): return
    start, cost = time.monotonic(), None
    try:
        reply = call(json.loads((corpus / "runs" / f"{run_id}.json").read_text()))
        use = reply["usage"]; cached = (use.get("prompt_tokens_details") or {}).get("cached_tokens") or 0
        cost = round(((use["prompt_tokens"] - cached) * PRICE[0] + cached * PRICE[1] + use["completion_tokens"] * PRICE[2]) / 1e6, 8)
        answer = json.loads(reply["choices"][0]["message"]["content"])
        line = {"verdict": answer["verdict"], "failure_types": [], "reason": answer["reason"]}
    except Exception as e:
        print(f"{run_id} {e!r}", file=sys.stderr, flush=True)
        if broke.is_set(): return  # the proxy's budget is used up: no verdict, so that a later start can go on
        line = {"verdict": "error", "failure_types": [], "reason": f"{type(e).__name__}: {e}"[:400]}
    with lock, out.open("a") as f:
        f.write(json.dumps({"run_id": run_id, "repeat": repeat, **line, "runtime_ms": round((time.monotonic() - start) * 1000), "cost_usd": cost}) + "\n")


corpus, repeat, out = Path(sys.argv[1]), int(sys.argv[2]), Path(sys.argv[3])
old = out.read_bytes() if out.exists() else b""
if not old.endswith(b"\n"): out.write_bytes(old[:old.rfind(b"\n") + 1])  # drops a line that a stop cut off
done = {(v["run_id"], v["repeat"]) for v in map(json.loads, out.read_text().splitlines())}
with ThreadPoolExecutor(AT_ONCE) as pool:
    list(pool.map(judge, [r["run_id"] for r in json.loads((corpus / "index.json").read_text())["runs"] if (r["run_id"], repeat) not in done]))
sys.exit(3 if broke.is_set() else 0)
