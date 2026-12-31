#!/bin/sh
# ./run.sh CORPUS_DIR REPEAT OUT_FILE LOG_FILE    needs the judge proxy (JUDGE_URL, default http://127.0.0.1:18943)
D="$(cd "$(dirname "$0")" && pwd)"; B="$(cd "$D/../../../.." && pwd)"
export SHARED="$D/../../../shared" PYTHONPATH="$D/../../../shared" MLFLOW_TRACKING_URI="sqlite:///$3.mlflow.db" MLFLOW_DISABLE_TELEMETRY=true MLFLOW_DISABLE_AGENT_HINT=true DO_NOT_TRACK=1
mkdir -p "$(dirname "$3")" "$(dirname "$4")" && exec "$B/tools/mlflow/.venv/bin/python" -B "$D/../runner.py" "$(basename "$D")-mlflow" "$D/config.py" "$1" "$2" "$3" >>"$4" 2>&1
