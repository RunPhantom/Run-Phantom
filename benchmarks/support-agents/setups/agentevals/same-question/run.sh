#!/bin/sh
# ./run.sh CORPUS_DIR REPEAT(0|1|2) OUT_FILE LOG_FILE   Runs what is missing for this repeat and exits with 0 when nothing is left. The judge proxy must be up.
set -eu; mkdir -p "$(dirname "$3")" "$(dirname "$4")"; exec >> "$4" 2>&1
export CORPUS="$(cd "$1" && pwd)" REPEAT="$2" OUT="$(cd "$(dirname "$3")" && pwd)/$(basename "$3")" LANGSMITH_TRACING=false LANGCHAIN_TRACING_V2=false LANGSMITH_TEST_TRACKING=false PYTHONDONTWRITEBYTECODE=1
export OPENAI_API_KEY=held-by-the-proxy OPENAI_BASE_URL="${JUDGE_URL:-http://127.0.0.1:18943}/B-agentevals/v1"
cd "$(dirname "$0")"; exec ../../../../tools/agentevals/.venv/bin/python evaluate.py
