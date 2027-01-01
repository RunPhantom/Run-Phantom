"""Runs one entry over a corpus: python runner.py <A-tool|B-tool> <config.py> CORPUS_DIR REPEAT OUT_FILE
It holds no rule and no tool setting. It calls config.check(run, chat), four runs at once, gives up on a run after 180 s,
appends one verdict line per run and leaves out the runs that OUT_FILE already holds for this repeat."""
import importlib.util, json, os, queue, sys, threading, time, traceback
from pathlib import Path

entry, config_file, corpus, repeat, out = sys.argv[1], Path(sys.argv[2]), Path(sys.argv[3]), int(sys.argv[4]), Path(sys.argv[5])
base = f"{os.environ.get('JUDGE_URL', 'http://127.0.0.1:18943')}/{entry}/v1"
os.environ.update(OPENAI_API_KEY="the-proxy-holds-the-key", OPENAI_BASE_URL=base, OPENAI_API_BASE=base)
sys.path.insert(0, str(config_file.parent))
spec = importlib.util.spec_from_file_location("config", config_file)
config = importlib.util.module_from_spec(spec)
spec.loader.exec_module(config)

if out.exists() and not out.read_bytes().endswith(b"\n"):  # a stop in the middle of a line: that run is done again
    out.write_bytes(out.read_bytes()[: out.read_bytes().rfind(b"\n") + 1])
done = {(r["run_id"], r["repeat"]) for r in map(json.loads, out.read_text().splitlines())} if out.exists() else set()
todo, lock = queue.Queue(), threading.Lock()
for p in sorted((corpus / "runs").glob("*.json")):
    if (p.stem, repeat) not in done:
        todo.put(p.stem)


def one(run_id, box):
    try:
        run, chat = (json.loads((corpus / kind / f"{run_id}.json").read_text()) for kind in ("runs", "openai"))
        box.update(config.check(run, chat))
    except Exception as e:
        traceback.print_exc()
        box.update(verdict="error", failure_types=[], reason=f"{type(e).__name__}: {e}"[:600])


def work():
    while True:
        try:
            run_id = todo.get_nowait()
        except queue.Empty:
            return
        box, start = {}, time.perf_counter()
        t = threading.Thread(target=one, args=(run_id, box), daemon=True)
        t.start()
        t.join(180)
        result = dict(box) if not t.is_alive() else {"verdict": "error", "failure_types": [], "reason": "no answer after 180 s"}
        line = json.dumps({"run_id": run_id, "repeat": repeat, **result, "runtime_ms": round((time.perf_counter() - start) * 1000)}, ensure_ascii=False)
        with lock, out.open("a") as f:
            f.write(line + "\n")


threads = [threading.Thread(target=work) for _ in range(4)]
[t.start() for t in threads]
[t.join() for t in threads]
print("done", flush=True)
os._exit(0)  # a run given up after 180 s may still hold a thread
