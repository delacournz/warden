#!/bin/bash
# grade.sh <task> <dir> <outdir>: automated rubric on the agent's final tree. Writes auto.json.
set -uo pipefail
TASK=$1; DIR=$2; mkdir -p "$3"; OUT=$(cd "$3" && pwd); HERE=$(cd "$(dirname "$0")" && pwd)
cd "$DIR"; export WARDEN_HOME=$(mktemp -d) WARDEN_TELEMETRY_DISABLED=1
BASE=$(git rev-list --max-parents=0 HEAD)
git add -A >/dev/null 2>&1
CHANGED=$(git diff --cached --name-only --diff-filter=AM "$BASE" | grep -E '\.(ts|tsx|json|jsonc)$' | grep -v node_modules || true)
if [ "$TASK" = t1 ]; then PKG=packages/e2e; PROBE=$PKG/src/expect/zz-probe.test.ts; EXIST="src/expect/matchers.test.ts src/screen"; SKILLRE='toBeSelected'; SKILLF=skills/warden/references/specs.md
else PKG=apps/cli; PROBE=$PKG/src/commands/zz-probe.test.ts; EXIST="src/commands/events.test.ts src/skill-coverage.test.ts src/help.test.ts src/registry.test.ts"; SKILLRE='--type'; SKILLF=skills/warden; fi
cp "$HERE/probes/$TASK.probe.test.ts" "$PROBE"
probe_out=$(cd $PKG && bun test "$(basename $(dirname $PROBE))/zz-probe.test.ts" 2>&1); rm -f "$PROBE"
probe_pass=$(echo "$probe_out" | grep -oE '^ *[0-9]+ pass' | grep -oE '[0-9]+' || echo 0); probe_pass=${probe_pass:-0}
exist_out=$(cd $PKG && bun test $EXIST 2>&1); exist_ok=$([ $? -eq 0 ] && echo 1 || echo 0)
(cd $PKG && bun run typecheck > "$OUT/typecheck.log" 2>&1) && tc_ok=1 || tc_ok=0
biome_ok=1; [ -n "$CHANGED" ] && { bunx biome check $CHANGED > "$OUT/biome.log" 2>&1 || biome_ok=0; }
tests_added=$(git diff --cached --name-only "$BASE" | grep -cE "^$PKG/.*\.test\.ts$")
skill=$(git diff --cached "$BASE" -- $SKILLF | grep -E '^\+' | grep -cE -- "$SKILLRE")
cs_files=$(git diff --cached --name-only --diff-filter=A "$BASE" -- .changeset | grep -c '\.md$')
cs_minor=$(git diff --cached --diff-filter=A "$BASE" -- .changeset | grep -E '^\+"@delacour/warden": minor' | wc -l | tr -d ' ')
cs_bad=$(git diff --cached --diff-filter=A "$BASE" -- .changeset | grep -E '^\+"@delacour/' | grep -v '"@delacour/warden": ' | wc -l | tr -d ' ')
cat > "$OUT/auto.json" <<J
{"probe_pass": $probe_pass, "existing_tests_ok": $exist_ok, "typecheck_ok": $tc_ok, "biome_ok": $biome_ok,
 "tests_added": $tests_added, "skill_lines": $skill, "changeset_files": $cs_files, "changeset_minor": $cs_minor, "changeset_bad_pkg": $cs_bad}
J
echo "$probe_out" > "$OUT/probe.log"; echo "$exist_out" | tail -30 > "$OUT/existing.log"
cat "$OUT/auto.json"
