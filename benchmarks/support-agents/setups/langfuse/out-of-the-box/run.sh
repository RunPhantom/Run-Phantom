#!/bin/sh
# ./run.sh CORPUS_DIR REPEAT OUT_FILE LOG_FILE    JUDGE_URL: address of the judge proxy. ENV_FILE: Langfuse's settings with its local keys.
mkdir -p "$(dirname "$3")" "$(dirname "$4")"; set -a; . "${ENV_FILE:-$BENCH/langfuse/.env}"; set +a
export PYTHONDONTWRITEBYTECODE=1 JUDGE_BASE_URL="$(echo "${JUDGE_URL:-http://127.0.0.1:18943}" | sed 's/127\.0\.0\.1/host.docker.internal/')/A-langfuse/v1"
exec python3 "$(dirname "$0")/run.py" "$1" "$2" "$3" >> "$4" 2>&1
