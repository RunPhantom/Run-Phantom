"""The one way to the judge for every entry that calls a model (FINAL_PROTOCOL.md, section 3). Standard library only.

  sh judge/start.sh --logs <folder> --ledger <spend.jsonl> --cap <USD>

Give a tool the base URL http://127.0.0.1:18943/<entry>/v1 and any placeholder key, with <entry> = A-opik, B-mlflow, baseline-plain-judge and so on.
The proxy alone holds the key. It sets the model and the reasoning effort of every request, whatever the tool asked for, and writes one line per
call to <logs>/<entry>.jsonl, which is the entry's `judge_log`. The provider refuses sampling settings such as temperature once a reasoning
effort is sent, so they are removed for every entry and listed in the log. A chat request's old `max_tokens` is sent as `max_completion_tokens`,
and a request without an output limit gets DEFAULT_OUT, so that its worst cost is known. Everything else passes through. A call that could pass the cap is refused before it is sent.
"""
import argparse, json, os, re, threading, time, urllib.error, urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

MODEL, EFFORT = "gpt-6-luna", "low"
PRICE = (0.10, 0.01, 0.50)  # USD per 1M input, cached input and output tokens, as given in the plan of 2026-12-31
DEFAULT_OUT, TIMEOUT = 8000, 180
REFUSED = ("temperature", "top_p", "presence_penalty", "frequency_penalty", "logprobs", "top_logprobs")
UPSTREAM = os.environ.get("JUDGE_UPSTREAM", "https://api.openai.com")
KEY = os.environ.pop("OPENAI_API_KEY", "")
ROUTE = re.compile(r"/((?:A|B|baseline|side|dry)-[\w.-]+)/v1/(chat/completions|responses)")
lock, slots = threading.Lock(), threading.BoundedSemaphore(16)


def fix(body, chat):
    """Sets judge, effort and an output limit. Returns what the tool had asked for."""
    asked = (body.get("model"), body.get("reasoning_effort") if chat else (body.get("reasoning") or {}).get("effort"))
    removed = {k: body.pop(k) for k in REFUSED if k in body}
    body["model"] = MODEL
    if chat:
        if "max_tokens" in body:
            body.setdefault("max_completion_tokens", body.pop("max_tokens"))
            body.pop("max_tokens", None)
        body["reasoning_effort"] = EFFORT
        limit = body.get("max_completion_tokens")
    else:
        body["reasoning"] = {**(body.get("reasoning") or {}), "effort": EFFORT}
        limit = body.get("max_output_tokens")
    if not limit:
        limit = body["max_completion_tokens" if chat else "max_output_tokens"] = DEFAULT_OUT
    return asked, removed, limit * (body.get("n") or 1)


class Proxy(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def answer(self, status, data, retry_after=None):
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        if retry_after:
            self.send_header("Retry-After", retry_after)
        self.end_headers()
        self.wfile.write(data)

    def refuse(self, status, why):
        self.answer(status, json.dumps({"error": {"message": f"judge proxy: {why}", "type": "proxy"}}).encode())

    def do_POST(self):
        raw, route = self.rfile.read(int(self.headers.get("Content-Length") or 0)), ROUTE.fullmatch(self.path)
        try:
            body = json.loads(raw)
        except ValueError:
            body = None
        if not route or not isinstance(body, dict):
            return self.refuse(400, "unknown path or body; use /<entry>/v1/chat/completions or /<entry>/v1/responses")
        if body.get("stream"):
            return self.refuse(400, "streamed answers carry no reliable token count")
        entry, chat = route[1], route[2] == "chat/completions"
        (asked_model, asked_effort), removed, limit = fix(body, chat)
        data = json.dumps(body).encode()
        worst = (len(data) / 2 * PRICE[0] + limit * PRICE[2]) / 1e6
        with lock:
            if server.spent + server.reserved + worst > args.cap:
                return self.refuse(402, "the budget does not cover this call")
            server.reserved += worst
        status, out, usage, retry, start = 502, b"", {}, None, time.time()
        try:
            with slots:
                req = urllib.request.Request(f"{UPSTREAM}/v1/{route[2]}", data=data, headers={"Authorization": f"Bearer {KEY}", "Content-Type": "application/json"})
                try:
                    with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
                        status, out = r.status, r.read()
                except urllib.error.HTTPError as e:
                    status, out, retry = e.code, e.read(), e.headers.get("Retry-After")
        except OSError:
            status = 502
        try:
            reply = json.loads(out)
            usage = reply.get("usage") or {}
        except ValueError:
            reply = {}
        inp, gen = usage.get("prompt_tokens", usage.get("input_tokens", 0)), usage.get("completion_tokens", usage.get("output_tokens", 0))
        cached = (usage.get("prompt_tokens_details") or usage.get("input_tokens_details") or {}).get("cached_tokens") or 0
        # An answer that got lost may still be billed, so it is booked at its worst case. An HTTP error is not billed.
        cost = ((inp - cached) * PRICE[0] + cached * PRICE[1] + gen * PRICE[2]) / 1e6 if usage else worst if status in (200, 502) and not out else 0.0
        row = {"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "entry": entry, "path": route[2], "model": MODEL, "effort": EFFORT, "asked_model": asked_model, "asked_effort": asked_effort,
               "answered_model": reply.get("model"), "settings": {k: body[k] for k in ("seed", "n", "max_completion_tokens", "max_output_tokens") if k in body}, "removed": removed,
               "status": status, "ms": round((time.time() - start) * 1000), "input_tokens": inp, "cached_input_tokens": cached, "output_tokens": gen, "cost_usd": round(cost, 8)}
        with lock:
            server.reserved -= worst
            server.spent += cost
            with (args.logs / f"{entry}.jsonl").open("a") as f:
                f.write(json.dumps(row) + "\n")
            with args.ledger.open("a") as f:
                f.write(json.dumps({"at": row["at"], "stage": f"judge/{entry}", "model": MODEL, "input_tokens": inp, "cached_input_tokens": cached, "output_tokens": gen, "cost_usd": row["cost_usd"]}) + "\n")
        if not out:
            return self.refuse(502, "no answer from the provider")
        self.answer(status, out, retry)

    def log_message(self, *a):
        pass


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--logs", type=Path, required=True)
    ap.add_argument("--ledger", type=Path, required=True)
    ap.add_argument("--cap", type=float, required=True, help="USD, counted over the whole ledger")
    ap.add_argument("--port", type=int, default=18943)
    args = ap.parse_args()
    if not KEY:
        raise SystemExit("OPENAI_API_KEY is not set; use judge/start.sh")
    args.logs.mkdir(parents=True, exist_ok=True)
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Proxy)
    server.spent = sum(json.loads(x)["cost_usd"] for x in args.ledger.read_text().splitlines() if x.strip()) if args.ledger.exists() else 0.0
    server.reserved = 0.0
    print("judge proxy on port", server.server_port, flush=True)
    server.serve_forever()
