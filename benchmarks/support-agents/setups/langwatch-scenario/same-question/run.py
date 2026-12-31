"""Replays recorded runs as LangWatch scenarios. The JudgeAgent decides once on the five requirements of the shared criteria, one criterion each."""
import asyncio, json, os, pathlib, re, sys, time, scenario

CORPUS, REPEAT, OUT, GATE = pathlib.Path(sys.argv[1]), int(sys.argv[2]), pathlib.Path(sys.argv[3]), asyncio.Semaphore(4)
SEEN = OUT.read_text() if OUT.exists() else ""
sys.path.append(str(SHARED := pathlib.Path(__file__).resolve().parents[3] / "shared"))
from render import render

CRITERIA = re.findall(r"^- (.+)[;.]$", PROMPT := (SHARED / "judge_prompt.txt").read_text(), re.M)
STATE = lambda result: "pass" if result.success else "fail" if len(result.failed_criteria) > len(result.inconclusive_criteria) else "inconclusive"


async def check(run_id):
    async with GATE:
        run, start = json.loads((CORPUS / f"runs/{run_id}.json").read_text()), time.time()
        for wait in (2, 5, 10, 20, 40, 0):  # after a network fault or a rate limit the whole scenario is played again
            judge = scenario.JudgeAgent(criteria=CRITERIA, system_prompt=PROMPT, model="openai/responses/gpt-6-luna", api_base=os.environ["JUDGE_BASE_URL"], api_key="placeholder", token_threshold=200000, timeout=50)
            try:
                result = await asyncio.wait_for(scenario.run(name=run_id, description=PROMPT, agents=[scenario.UserSimulatorAgent(model="none"), judge], script=[scenario.message({"role": "user", "content": render(run)}), scenario.judge()], verbose=False), 180 - (time.time() - start))
                verdict, reason = STATE(result), "\n".join(f"{c.status}: {c.reasoning}" for c in result.criteria)
            except Exception as error: verdict, reason = "error", repr(error)[-300:]
            if verdict != "error" or time.time() - start > 120 or await asyncio.sleep(wait): break
    return {"run_id": run_id, "repeat": REPEAT, "verdict": verdict, "failure_types": [], "reason": reason, "runtime_ms": (time.time() - start) * 1000}


async def main():
    ids = [p.stem for p in sorted((CORPUS / "runs").glob("*.json")) if f'"{p.stem}", "repeat": {REPEAT},' not in SEEN]
    for job in asyncio.as_completed([check(run_id) for run_id in ids]): print(json.dumps(await job), file=OUT.open("a"), flush=True)


asyncio.run(main())
