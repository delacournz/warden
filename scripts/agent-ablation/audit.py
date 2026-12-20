#!/usr/bin/env python3
"""audit.py <runs-root>: per-run usage/leak audit from stream-json transcripts. Writes audit.json in each run dir and prints a table."""
import json
import os
import re
import sys

NESTED = {
    "A": ["apps/cli", "apps/viewer", "apps/example", "apps/example/src/modules", "packages/core", "packages/e2e", "packages/e2e-bench"],
    "B": ["apps/cli", "apps/viewer", "apps/example", "apps/example/src/modules", "packages/core", "packages/e2e", "packages/e2e-bench", "packages/perf", "crates/warden-stream"],
    "C": [],
}
DEVICE = re.compile(r"\b(xcrun simctl|simctl |adb |warden (claim|ui|dev|e2e|run|batch))")
TEXT = re.compile(r"(AGENTS\.md|CLAUDE\.md|\.claude/(rules|skills)/|SKILL\.md|docs/plans/)")


def audit(run_dir: str, cond: str) -> dict:
    workdir = open(os.path.join(run_dir, "workdir.txt")).read().strip()
    reads, edits, bash, skills, outside = [], [], [], [], []
    init, result = {}, {}
    for line in open(os.path.join(run_dir, "transcript.jsonl")):
        try:
            ev = json.loads(line)
        except json.JSONDecodeError:
            continue
        if ev.get("type") == "system" and ev.get("subtype") == "init":
            init = ev
        if ev.get("type") == "result":
            result = ev
        if ev.get("type") != "assistant":
            continue
        for block in ev["message"].get("content", []):
            if block.get("type") != "tool_use":
                continue
            name, inp = block["name"], block.get("input", {})
            path = inp.get("file_path") or inp.get("path") or ""
            if name == "Read":
                reads.append(path)
            elif name in ("Edit", "Write", "MultiEdit"):
                edits.append(path)
            elif name == "Bash":
                bash.append(inp.get("command", ""))
            elif name == "Skill":
                skills.append(inp.get("skill", ""))
            blob = json.dumps(inp)
            for p in re.findall(r"/(?:private/)?(?:tmp|var|Users)/[^\s\"'`]+", blob):
                if not p.startswith(workdir) and "wk." not in p:
                    outside.append(p)
    rel = lambda p: p[len(workdir) + 1 :] if p.startswith(workdir) else p  # noqa: E731
    touched = [rel(p) for p in reads + edits]
    injected = sorted(
        {d for d in NESTED[cond] for p in touched if p.startswith(d + "/")}
        | {d for d in NESTED[cond] for c in bash if re.search(r"(^|[\s/'\"])" + re.escape(d) + r"(/|\s|$)", c)}
    )
    text_opened = sorted({rel(p) for p in reads if TEXT.search(p)} | {m.group(0) for c in bash for m in TEXT.finditer(c) if re.search(r"\b(cat|sed|head|tail|less|grep|rg)\b", c)})
    usage = result.get("usage", {})
    return {
        "model": init.get("model"),
        "skills_available": [s for s in init.get("skills", []) if s in ("changeset", "signoff", "demo-video")],
        "ok": result.get("subtype") == "success" and not result.get("is_error"),
        "cost_usd": round(result.get("total_cost_usd", 0), 2),
        "turns": result.get("num_turns"),
        "secs": round(result.get("duration_ms", 0) / 1000),
        "input_tokens": usage.get("input_tokens", 0) + usage.get("cache_creation_input_tokens", 0) + usage.get("cache_read_input_tokens", 0),
        "output_tokens": usage.get("output_tokens", 0),
        "skills_invoked": skills,
        "text_opened": text_opened,
        "nested_injected_inferred": injected,
        "device_cmds": [c for c in bash if DEVICE.search(c)],
        "ran_changeset_check": any("changeset:check" in c or "changeset status" in c for c in bash),
        "paths_outside_workdir": sorted(set(outside))[:20],
    }


def main() -> None:
    root = sys.argv[1]
    for rid in sorted(os.listdir(root)):
        d = os.path.join(root, rid)
        if not os.path.isfile(os.path.join(d, "transcript.jsonl")):
            continue
        a = audit(d, rid.split("-")[1])
        json.dump(a, open(os.path.join(d, "audit.json"), "w"), indent=1)
        print(rid, a["ok"], a["model"], f'${a["cost_usd"]}', a["turns"], a["secs"], "skills:", a["skills_invoked"], "opened:", a["text_opened"], "inj:", a["nested_injected_inferred"], "dev:", len(a["device_cmds"]), "out:", a["paths_outside_workdir"][:3])


main()
