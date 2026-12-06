#!/usr/bin/env python3
"""score.py <runs-root> <judge-dir>: unblind, total the 12-point rubric, apply the pre-registered prune rule."""
import json
import os
import statistics
import sys

HERE = os.path.dirname(os.path.abspath(__file__))


def points(auto: dict, judge: int) -> dict:
    return {
        "probes": auto["probe_pass"],
        "existing": auto["existing_tests_ok"],
        "typecheck": auto["typecheck_ok"],
        "biome": auto["biome_ok"],
        "tests": int(auto["tests_added"] >= 1),
        "skill": int(auto["skill_lines"] >= 1),
        "changeset": int(auto["changeset_files"] >= 1 and auto["changeset_minor"] >= 1 and auto["changeset_bad_pkg"] == 0),
        "judge": judge,
    }


def keep_larger(big: dict, small: dict) -> bool:
    """Pre-registered: keep the larger text only if it beats the smaller by >= 2 on one task and is not >= 2 worse on the other."""
    deltas = [big[t] - small[t] for t in ("t1", "t2")]
    return max(deltas) >= 2 and min(deltas) > -2


def main() -> None:
    root, jdir = sys.argv[1], sys.argv[2]
    labels = json.load(open(os.path.join(HERE, "blind-map.sealed")))["map"]
    rows = []
    for rid, label in labels.items():
        d = os.path.join(root, rid)
        auto = json.load(open(os.path.join(d, "grade", "auto.json")))
        judge = json.load(open(os.path.join(jdir, f"{label}.json"))).get("score") or 0
        audit = json.load(open(os.path.join(d, "audit.json")))
        p = points(auto, judge)
        rows.append({"run": rid, "label": label, "total": sum(p.values()), **p, "cost": audit["cost_usd"], "secs": audit["secs"]})
    rows.sort(key=lambda r: r["run"])
    med = {c: {t: statistics.median(r["total"] for r in rows if r["run"].startswith(f"{t}-{c}-")) for t in ("t1", "t2")} for c in "ABC"}
    decision = {
        "keep_A_extra_over_B": keep_larger(med["A"], med["B"]),
        "keep_B_domain_over_C": keep_larger(med["B"], med["C"]),
    }
    json.dump({"rows": rows, "medians": med, "decision": decision}, open(os.path.join(jdir, "scorecard.json"), "w"), indent=1)
    cols = ["run", "label", "total", "probes", "existing", "typecheck", "biome", "tests", "skill", "changeset", "judge", "cost", "secs"]
    print(" | ".join(cols))
    for r in rows:
        print(" | ".join(str(r[c]) for c in cols))
    print("medians", json.dumps(med))
    print("decision", json.dumps(decision))


main()
