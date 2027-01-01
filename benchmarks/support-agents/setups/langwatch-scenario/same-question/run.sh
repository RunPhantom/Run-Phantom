#!/bin/sh
# ./run.sh CORPUS_DIR REPEAT OUT_FILE LOG_FILE    JUDGE_URL: address of the judge proxy. No LangWatch account, no upload, no browser, no telemetry.
mkdir -p "$(dirname "$3")" "$(dirname "$4")"; unset LANGWATCH_API_KEY OPENAI_API_KEY
export SCENARIO_HEADLESS=true SCENARIO_DISABLE_SIMULATION_REPORT_INFO=1 LITELLM_LOCAL_MODEL_COST_MAP=True LITELLM_TELEMETRY=False DO_NOT_TRACK=1 PYTHONDONTWRITEBYTECODE=1 JUDGE_BASE_URL="${JUDGE_URL:-http://127.0.0.1:18943}/B-langwatch-scenario/v1"
exec "${SCENARIO_PYTHON:-$BENCH/tools/langwatch-scenario/.venv/bin/python}" "$(dirname "$0")/run.py" "$1" "$2" "$3" >> "$4" 2>&1
