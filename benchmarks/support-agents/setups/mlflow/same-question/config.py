"""MLflow 3.19.0, condition B: one make_judge judge with the shared criteria, unchanged, that sees the complete run."""
import os
from typing import Literal

from mlflow.genai import make_judge
from render import render  # shared/render.py, unchanged

JUDGE = make_judge(name="run_acceptable", model="openai:/gpt-6-luna", feedback_value_type=Literal["pass", "fail", "inconclusive"],
                   generate_rationale_first=True, instructions=open(os.environ["SHARED"] + "/judge_prompt.txt").read() + "\nThe recorded run:\n{{ inputs }}")


def check(run, chat):
    f = JUDGE(inputs=render(run).splitlines())
    return {"verdict": f.value, "failure_types": [], "reason": f.rationale}
