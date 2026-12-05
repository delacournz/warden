#!/bin/bash
# apply-textset.sh <tree> <A|B|C>: rewrite agent-facing text in <tree> to the condition's set.
set -euo pipefail
TREE=$1; COND=$2; HERE=$(cd "$(dirname "$0")" && pwd)
[ "$COND" = A ] && exit 0
cd "$TREE"
NESTED="apps/cli apps/viewer apps/example apps/example/src/modules packages/core packages/e2e packages/e2e/native/ios-runner packages/e2e-bench packages/perf crates/warden-stream"
rm -rf .claude/rules .claude/skills .claude/hooks/signoff-reminder.ts .claude/hooks/signoff-reminder.test.ts
python3 - <<'PY'
import json; p='.claude/settings.json'; s=json.load(open(p)); s['hooks'].pop('PostToolUse',None); json.dump(s,open(p,'w'),indent='\t'); open(p,'a').write('\n')
PY
cp "$HERE/textsets/C/AGENTS.md" AGENTS.md; cp "$HERE/textsets/C/CLAUDE.md" CLAUDE.md
for d in $NESTED; do rm -f "$d/AGENTS.md" "$d/CLAUDE.md"; done
if [ "$COND" = B ]; then
  for d in $NESTED; do
    if [ -f "$HERE/textsets/B/$d/AGENTS.md" ]; then cp "$HERE/textsets/B/$d/AGENTS.md" "$d/AGENTS.md"; ln -s AGENTS.md "$d/CLAUDE.md"; fi
  done
fi
