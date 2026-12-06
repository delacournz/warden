#!/bin/bash
# next-run.sh <outroot>: run the next pending replicate (interleaved order), one at a time. Prints what it ran.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd); ROOT=$1
for i in 1 2 3; do for t in t1 t2; do for c in A B C; do
  id="$t-$c-$i"
  grep -qs "exit=0" "$ROOT/$id/meta.txt" && continue
  [ -d "$ROOT/$id" ] && mv "$ROOT/$id" "$ROOT/../invalid/$id-$(date +%s)"
  "$HERE/run.sh" "$t" "$(git -C "$HERE" rev-parse "ablation/cond-$c")" "$ROOT/$id"
  echo "done $id $(cat "$ROOT/$id/meta.txt")"; exit 0
done; done; done
echo "all done"
