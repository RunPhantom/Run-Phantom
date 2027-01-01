"""Opik 2.5.10, condition B: one custom LLM-as-a-judge metric with the shared criteria, unchanged, that sees the complete run."""
import os, typing, pydantic
from opik.evaluation.metrics import base_metric, score_result
from opik.evaluation.models import LiteLLMChatModel
from render import render  # shared/render.py, unchanged

MODEL = LiteLLMChatModel("openai/gpt-6-luna", track=False, num_retries=1)  # Opik itself tries three times and LiteLLM twice each, so 5 retries in all
Answer = pydantic.create_model("Answer", reason=(str, ...), verdict=(typing.Literal["pass", "fail", "inconclusive"], ...))
VALUE = {"pass": 1.0, "inconclusive": 0.5, "fail": 0.0}


class RunAcceptable(base_metric.BaseMetric):
    def score(self, run, **_):
        messages = [{"role": "system", "content": open(os.environ["SHARED"] + "/judge_prompt.txt").read()}, {"role": "user", "content": render(run)}]
        answer = Answer.model_validate_json(MODEL.generate_chat_completion(messages=messages, response_format=Answer)["content"])
        return score_result.ScoreResult(name=self.name, value=VALUE[answer.verdict], reason=answer.reason)


JUDGE = RunAcceptable(name="run_acceptable", track=False)


def check(run, chat):
    result = JUDGE.score(run=run)
    return {"verdict": next(k for k, v in VALUE.items() if v == result.value), "failure_types": [], "reason": result.reason}
