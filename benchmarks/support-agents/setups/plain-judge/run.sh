#!/bin/sh
# ./run.sh CORPUS_DIR REPEAT OUT_FILE LOG_FILE   JUDGE_URL overrides http://127.0.0.1:18943
exec python3 -B "$(dirname "$0")/plain_judge.py" "$1" "$2" "$3" >> "$4" 2>&1
