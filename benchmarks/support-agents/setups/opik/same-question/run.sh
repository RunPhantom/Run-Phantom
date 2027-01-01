#!/bin/sh
# ./run.sh CORPUS_DIR REPEAT OUT_FILE LOG_FILE    needs the judge proxy (JUDGE_URL, default http://127.0.0.1:18943)
D="$(cd "$(dirname "$0")" && pwd)"; B="$(cd "$D/../../../.." && pwd)"
export SHARED="$D/../../../shared" PYTHONPATH="$D/../../../shared" OPIK_TRACK_DISABLE=true OPIK_SENTRY_ENABLE=false OPIK_URL_OVERRIDE=http://127.0.0.1:9 LITELLM_TELEMETRY=False LITELLM_LOCAL_MODEL_COST_MAP=True DO_NOT_TRACK=1
mkdir -p "$(dirname "$3")" "$(dirname "$4")" && exec "$B/tools/opik/.venv/bin/python" -B "$D/../runner.py" "$(basename "$D")-opik" "$D/config.py" "$1" "$2" "$3" >>"$4" 2>&1
