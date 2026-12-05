#!/bin/bash
# run.sh <task t1|t2> <condition commit> <outdir>: one fresh isolated headless agent run.
# The repo lives in a neutral random dir (no harness, probes or condition name anywhere above it).
set -uo pipefail
TASK=$1; SHA=$2; OUT=$3; HERE=$(cd "$(dirname "$0")" && pwd); REPO=$(git -C "$HERE" rev-parse --show-toplevel)
mkdir -p "$OUT"
WK=$(mktemp -d /private/tmp/claude-501/wk.XXXXXX); DIR="$WK/warden"
"$HERE/prepare.sh" "$REPO" "$SHA" "$DIR" > "$OUT/prepare.log" 2>&1 || { echo "prepare failed" > "$OUT/meta.txt"; exit 1; }
echo "$DIR" > "$OUT/workdir.txt"
export WARDEN_HOME="$WK/warden-home"; mkdir -p "$WARDEN_HOME"
export CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 WARDEN_TELEMETRY_DISABLED=1 DO_NOT_TRACK=1
cd "$DIR"
start=$(date +%s)
timeout 3600 claude -p "$(cat "$HERE/tasks/$TASK.txt")" \
  --model opus --setting-sources project --strict-mcp-config --mcp-config '{"mcpServers":{}}' \
  --permission-mode bypassPermissions --no-session-persistence \
  --output-format stream-json --verbose > "$OUT/transcript.jsonl" 2> "$OUT/stderr.txt"
echo "exit=$? secs=$(( $(date +%s) - start ))" > "$OUT/meta.txt"
git add -A >/dev/null 2>&1
git diff --cached "$(git rev-list --max-parents=0 HEAD)" > "$OUT/final.diff"
git diff --cached --stat "$(git rev-list --max-parents=0 HEAD)" > "$OUT/final.stat"
