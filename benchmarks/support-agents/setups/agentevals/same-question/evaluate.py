"""Runs the trajectory judge with the shared criteria over every run that has no verdict for this repeat."""
import asyncio, json, os, sys, time
from pathlib import Path
from agentevals.trajectory.llm import create_async_trajectory_llm_as_judge
from langchain_core.callbacks import get_usage_metadata_callback
from langchain_openai import ChatOpenAI

SHARED = Path(__file__).resolve().parents[3] / "shared"
sys.path.append(str(SHARED))
import render

CORPUS, OUT, REPEAT = Path(os.environ["CORPUS"]), Path(os.environ["OUT"]), int(os.environ["REPEAT"])
PROMPT = "<run>\n{run}\n</run>\n\n" + (SHARED / "judge_prompt.txt").read_text() + '\n\nScore true for "pass", false for "fail" or "inconclusive".'
judge = create_async_trajectory_llm_as_judge(prompt=PROMPT, judge=ChatOpenAI(model="gpt-6-luna", reasoning_effort="low", max_retries=5), feedback_key="policy_judge")


async def check(run_id, slots):
    async with slots:
        start, (run, chat) = time.perf_counter(), (json.loads((CORPUS / kind / f"{run_id}.json").read_text()) for kind in ("runs", "openai"))
        with get_usage_metadata_callback() as usage:
            try: result = await asyncio.wait_for(judge(outputs=chat["messages"], run=render.render(run)), 180)
            except Exception as error: result = {"score": None, "comment": repr(error)}
        cost = sum((u["input_tokens"] - 0.9 * u.get("input_token_details", {}).get("cache_read", 0)) * 0.10 + u["output_tokens"] * 0.50 for u in usage.usage_metadata.values()) / 1e6
        row = {"run_id": run_id, "repeat": REPEAT, "verdict": {True: "pass", False: "fail"}.get(result["score"], "error"), "failure_types": [], "reason": result["comment"], "runtime_ms": round((time.perf_counter() - start) * 1000), "cost_usd": cost}
        with OUT.open("a") as f: f.write(json.dumps(row) + "\n")


async def main():
    done = {r["run_id"] for r in map(json.loads, OUT.read_text().splitlines()) if r["repeat"] == REPEAT} if OUT.exists() else set()
    slots = asyncio.Semaphore(4)
    await asyncio.gather(*(check(p.stem, slots) for p in sorted((CORPUS / "runs").glob("*.json")) if p.stem not in done))


asyncio.run(main())
