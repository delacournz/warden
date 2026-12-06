# Agent-text ablation: results

Pre-registration: [PREREG.md](PREREG.md), committed in `0d80463d` and amended in `e3343f7c`, both before run 1. Raw per-run audits and the unblinded scorecard are in `results/`.

## Validity

- **18/18 valid.** Every run used Opus, ended in success, ran no device commands and made no reads of the harness, probes or prereg.
- **3 runs were invalid and rerun:** t2-{A,B,C}-1. The background job was killed at the 2 h limit twice at host load 160–176. Their transcripts are kept outside the repo.
- **Deviation:** after those kills, runs went one at a time instead of 3 in parallel. That is still within "at most 3" and still interleaved in A, B, C order.
- **Grading** ran serially after the last run. The judge (Sonnet, no tools, sealed labels) scored before the map was read.

## Scorecard (12-point rubric)

| | t1 median | t2 median | t1 mean $ / s / input tok | t2 mean $ / s / input tok |
|---|---|---|---|---|
| **A** full (~201 KB) | 12 | 12 | 1.42 / 317 / 2.32 M | 1.09 / 235 / 2.01 M |
| **B** domain (~6.6 KB) | 12 | 12 | 0.70 / 181 / 1.30 M | 0.78 / 187 / 1.53 M |
| **C** root (1.7 KB) | 12 | 12 | 0.88 / 125 / 1.46 M | 0.93 / 270 / 1.82 M |

All 18 runs scored 12/12 on every item:
- probes 5/5
- existing tests
- typecheck
- Biome
- tests added
- skill updated
- changeset `minor`
- judge 1

**Decision under the pre-registered rule:**
- `keep_A_extra_over_B = false`
- `keep_B_domain_over_C = false`

So C is adopted for the text the eval reached.

## What the text did

- **A cost more for the same score.** On t1 it was about 1.6–2× the cost and wall time of B and C, with ~60% more input tokens.
- **A's runs opened docs.** All three A runs opened AGENTS.md, `.claude/skills` and `docs/plans`. They touched 3–4 dirs with nested CLAUDE.md, mostly `apps/example` and `packages/e2e-bench`, which neither task needed.
- **C needed no docs.** Its runs opened no instruction file and still hit the changeset, skill and TDD items. Every condition ran `bun run changeset:check`, 17 of 18 runs. The check, not the prose, is what carried that rule.
- **No help and no harm.** The extra text did not help on any rubric item. It did not hurt quality either; it cost tokens and time.

## Limits

- **Ceiling.** C itself states the changeset, skill-sync and TDD rules, so this shows the larger text adds nothing over C. It does not show C's 1.7 KB earns its place.
- **Untested text.** Neither task reached the signoff and demo-video skills, the signoff rule, or the viewer, stream, core, bench, example and perf docs. Those were decided by classification: restated or enforced prose deleted, judgment kept tersely.
- **Small sample.** Two tasks and 3 replicates detect only large effects (≥2 points).
- **Failure modes.** None recurred, since every item passed. No new tests or lints came out of the eval.
