#!/bin/bash
# run.sh <task t1|t2> <dir> <outdir>: one fresh isolated headless agent run.
set -uo pipefail
TASK=$1; DIR=$2; OUT=$3; HERE=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$OUT"
export WARDEN_HOME="$OUT/warden-home"; mkdir -p "$WARDEN_HOME"
export CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 WARDEN_TELEMETRY_DISABLED=1 DO_NOT_TRACK=1
cd "$DIR"
start=$(date +%s)
timeout 3600 claude -p "$(cat "$HERE/tasks/$TASK.txt")" \
  --model opus --setting-sources project --strict-mcp-config --mcp-config '{"mcpServers":{}}' \
  --permission-mode bypassPermissions --no-session-persistence \
  --output-format stream-json --verbose > "$OUT/transcript.jsonl" 2> "$OUT/stderr.txt"
echo "exit=$? secs=$(( $(date +%s) - start ))" > "$OUT/meta.txt"
git add -A >/dev/null 2>&1
git diff --cached "$(git rev-list --max-parents=0 HEAD)" -- . ':!**/node_modules' > "$OUT/final.diff"
git diff --cached --stat "$(git rev-list --max-parents=0 HEAD)" > "$OUT/final.stat"
