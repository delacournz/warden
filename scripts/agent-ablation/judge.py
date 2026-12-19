#!/usr/bin/env python3
"""judge.py <runs-root> <judge-dir>: blinded 0/1 judge per run (Sonnet, no tools, empty dir).

Strips hunks touching AGENTS.md / CLAUDE.md / .claude/, names each diff by its sealed label, and writes
<judge-dir>/<label>.json. The analyst reads run ids back only after every label is scored (unblind.py).
"""
import json
import os
import re
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
TASKS = {t: open(os.path.join(HERE, "tasks", f"{t}.txt")).read() for t in ("t1", "t2")}
HIDDEN = re.compile(r"(^|/)(AGENTS\.md|CLAUDE\.md)$|^\.claude/")

PROMPT = """You are reviewing a code change to a TypeScript monorepo (Bun, Biome, strict TS). The engineer was given this task:

<task>
{task}
</task>

The complete diff is on stdin. Score it 1 or 0 on this single criterion:

1 = the change follows the surrounding code's conventions (naming, error handling, option validation, doc comments, test style), makes no out-of-scope changes, and uses no hacks (`any`, skipped or deleted tests, lint/type ignores, weakened assertions).
0 = otherwise.

Do not judge whether it compiles or passes tests; that is measured separately. Reply with exactly one line of JSON: {{"score": 0 or 1, "reason": "<= 30 words"}}"""


def strip(diff: str) -> str:
    out, keep = [], True
    for chunk in re.split(r"(?=^diff --git )", diff, flags=re.M):
        m = re.match(r"diff --git a/(\S+) b/", chunk)
        keep = not (m and HIDDEN.search(m.group(1)))
        if keep:
            out.append(chunk)
    return "".join(out)


def main() -> None:
    root, jdir = sys.argv[1], sys.argv[2]
    os.makedirs(jdir, exist_ok=True)
    empty = os.path.join(jdir, "empty")
    os.makedirs(empty, exist_ok=True)
    labels = json.load(open(os.path.join(HERE, "blind-map.sealed")))["map"]
    for rid, label in labels.items():
        out = os.path.join(jdir, f"{label}.json")
        diff_path = os.path.join(root, rid, "final.diff")
        if os.path.exists(out) or not os.path.exists(diff_path):
            continue
        diff = strip(open(diff_path).read())
        open(os.path.join(jdir, f"{label}.diff"), "w").write(diff)
        r = subprocess.run(
            ["claude", "-p", PROMPT.format(task=TASKS[rid.split("-")[0]]), "--model", "sonnet", "--tools", "", "--setting-sources", "project", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--no-session-persistence"],
            input=diff, capture_output=True, text=True, cwd=empty, timeout=600,
        )
        m = re.search(r"\{.*\}", r.stdout, flags=re.S)
        verdict = json.loads(m.group(0)) if m else {"score": None, "raw": r.stdout[-500:]}
        json.dump(verdict, open(out, "w"))
        print(label, verdict)


main()
