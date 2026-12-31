#!/bin/sh
# ./run.sh CORPUS_DIR REPEAT(0|1|2) OUT_FILE LOG_FILE   Runs what is missing for this repeat and exits with 0 when nothing is left. The judge proxy must be up.
set -eu; mkdir -p "$(dirname "$3")" "$(dirname "$4")"; exec >> "$4" 2>&1
export CORPUS="$(cd "$1" && pwd)/runs" REPEAT="$2" OUT="$(cd "$(dirname "$3")" && pwd)/$(basename "$3")"; export PART="$OUT.$2.part.jsonl"
export PROMPTFOO_CONFIG_DIR="$OUT.home" PROMPTFOO_DISABLE_TELEMETRY=1 PROMPTFOO_DISABLE_UPDATE=1 PROMPTFOO_DISABLE_REMOTE_GENERATION=1 PROMPTFOO_DISABLE_SHARING=1 PROMPTFOO_EVAL_TIMEOUT_MS=180000 PROMPTFOO_RETRY_5XX=1 PROMPTFOO_REQUEST_BACKOFF_MS=2000 PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER=1 PROMPTFOO_ASSERTIONS_MAX_CONCURRENCY=1 \
  OPENAI_API_KEY=held-by-the-proxy OPENAI_BASE_URL="${JUDGE_URL:-http://127.0.0.1:18943}/B-promptfoo/v1" PROMPTFOO_PYTHON=python3 PYTHONDONTWRITEBYTECODE=1
cd "$(dirname "$0")"; [ "$(python3 glue.py)" = 0 ] && exit 0; export START="$(date +%s)"
../../../../tools/promptfoo/node_modules/.bin/promptfoo eval -c promptfooconfig.yaml --no-cache --no-share --no-progress-bar --no-table -j 4 -o "$PART" || true
[ "$(python3 glue.py)" = 0 ]
