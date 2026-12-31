#!/bin/sh
# ./run.sh CORPUS_DIR REPEAT OUT_FILE LOG_FILE    needs the judge proxy at JUDGE_URL
RP="${RP_DIR:?folder of Run Phantom at the frozen commit}"; [ "$(git -C "$RP" rev-parse HEAD)" = 03c3a804f1863d3678a1e73c5995f0f00bac7f22 ] && [ -z "$(git -C "$RP" status --porcelain)" ] || { echo "not the frozen commit" >&2; exit 1; }
exec python3 -B "$(dirname "$0")/entry.py" "$RP" "${ASK_MODEL:-yes}" "$@"
