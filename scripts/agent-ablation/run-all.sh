#!/bin/bash
# run-all.sh <outroot> [task] [replicate]: the 18 runs (or one task/replicate batch: A, B, C in parallel), 3 at a time.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd); ROOT=$1; ONLY_T=${2:-}; ONLY_I=${3:-}; mkdir -p "$ROOT"
sha() { git -C "$HERE" rev-parse "ablation/cond-$1"; }
for i in 1 2 3; do for t in t1 t2; do for c in A B C; do
  [ -n "$ONLY_T" ] && [ "$t" != "$ONLY_T" ] && continue; [ -n "$ONLY_I" ] && [ "$i" != "$ONLY_I" ] && continue; echo "$t $c $i"; done; done; done |
  xargs -P 3 -L 1 bash -c 'id="$0-$1-$2"; [ -s "'"$ROOT"'/$id/meta.txt" ] && grep -q "exit=0" "'"$ROOT"'/$id/meta.txt" && exit 0; "'"$HERE"'/run.sh" "$0" "$(git -C "'"$HERE"'" rev-parse "ablation/cond-$1")" "'"$ROOT"'/$id"; echo "done $id $(cat "'"$ROOT"'/$id/meta.txt")"'
