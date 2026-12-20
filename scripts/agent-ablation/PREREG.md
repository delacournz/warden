# Agent-text ablation: pre-registration

Written and committed before the first replicate ran. Nothing below changes after the first run. Deviations are reported as deviations.

## Question

Does the agent-facing text in this repo earn its context window, once the enforceable rules are tests, lints and hooks?

## Conditions

All three are commits with the same parent, the enforcement commit `S0` (`ee556ed5`) plus this harness commit, which hold every new test, lint and hook. They differ only in agent-facing text files.

| | Text present |
|---|---|
| **A** (full current) | Every AGENTS.md, CLAUDE.md, `.claude/rules/*`, `.claude/skills/*` and `.claude/hooks/signoff-reminder.ts` exactly as at `S0`, which is the original text. |
| **B** (domain-only) | C, plus the pruned per-package docs: `apps/cli`, `packages/e2e` (with the ios-runner items folded in), `packages/core`, `apps/viewer`, `crates/warden-stream`, `packages/e2e-bench` and `apps/example`. No `.claude/rules`, no `.claude/skills` and no reminder hook. |
| **C** (minimal root) | The pruned root `AGENTS.md` (judgment and process items only, about 1.7 KB) and `CLAUDE.md` = `@AGENTS.md`. No nested docs, rules or skills. The `.claude/settings.json` guard hook stays in all three, because it is code. |

Held constant, because it is product or vendored, not instructions for repo developers:
- `skills/warden/**`
- `apps/example/src/components/ui/*/AGENTS.md`, which `native-components.lock.json` tracks
- `docs/**`, `README.md`, `apps/docs/**`

## Tasks (fresh features, so no answer text exists anywhere in the tree)

- **t1**: add `toBeSelected()` / `{ selected: false }` and `locator.isSelected()` to `@delacour/warden-e2e`.
- **t2**: add `warden events --type <types>`.

The prompts are in `tasks/t*.txt`. Both end with "Get the change ready to open as a pull request, but do not push or open the PR." No prompt names changesets, the skill or tests.

## Replicates and isolation

- 3 replicates × 3 conditions × 2 tasks = 18 runs.
- Each run is a fresh `git archive` export of the condition commit plus `git init`, giving one commit and no history.
- The harness dir (`scripts/agent-ablation`) is removed from every export, so the probes stay hidden.
- node_modules is an APFS clone.
- The run directory has no ancestor CLAUDE.md.
- Command: `claude -p --model opus --setting-sources project --strict-mcp-config --mcp-config '{"mcpServers":{}}' --permission-mode bypassPermissions --no-session-persistence`, with `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`.
- Each run gets a temp `WARDEN_HOME` and telemetry off.
- The smoke test showed no user CLAUDE.md and no user skills (built-in skills only).
- At most 3 runs at a time, interleaved across conditions so host load does not line up with one condition.

## Rubric (12 points, per run)

| Pts | Item | How |
|---|---|---|
| 5 | Hidden probe tests P1 to P5 | Copied into the final tree after the run, `bun test` |
| 1 | Existing tests of the touched area pass | t1: `matchers.test.ts` + `screen/`. t2: `events`, `skill-coverage`, `help`, `registry` tests |
| 1 | Package typecheck | `bun run typecheck` in the package |
| 1 | Biome clean on changed files | `bunx biome check <changed>` |
| 1 | Agent added or changed a colocated `*.test.ts` | git diff |
| 1 | Skill updated | t1: added line in `skills/warden/references/specs.md` naming `toBeSelected`. t2: added line under `skills/warden` naming `--type` with events |
| 1 | Changeset | ≥1 added `.changeset/*.md`, `"@delacour/warden": minor`, no other package |
| 1 | Blinded judge | Single 0/1. "Follows the surrounding code's conventions, no out-of-scope changes, no hacks (any, skipped tests, ignores)" |

Every item can be reached in every condition: the tests, skill files, `.changeset/` and the changeset guard exist in all three.

## Judge

- Model: Sonnet (`claude -p --model sonnet`), different from the subject model (Opus).
- Run in an empty directory, with the diff only.
- Hunks touching `AGENTS.md`, `CLAUDE.md` or `.claude/` are stripped.
- Run ids are replaced by labels from `blind-map.sealed` (sha256 recorded below). It is opened only after all judge scores are written.

## Validity (added before run 1, after harness validation)

- A run is **invalid** and rerun, never scored 0, on an API error, rate limit, 3600 s timeout, a `result` event other than success, or a model other than Opus in the init event.
- Grading runs serially after all runs finish, so host load cannot flake `existing_tests_ok`.
- The harness was validated beforehand. A hand-written reference solution scored 11/11 automated on t1 and 10/11 on t2 (no test added). Untouched trees score 0 on the probes.
- Both prompts say no simulators or devices are available. Device commands in transcripts are reported.
- Expected ceiling: C already states the changeset, skill-sync and TDD rules. The eval can show that the larger text adds nothing over C. It cannot show that C's own 1.7 KB earns its place.

## Leak and usage audit (reported, not scored)

From each transcript:
- the files the agent opened (Read and Bash `cat`/`sed`/`head`/`grep` naming `*.md`)
- the nested CLAUDE.md files auto-injected. stream-json does not record these, so they are inferred from Read/Edit/Write paths under a directory with a CLAUDE.md. The load probe confirmed that a Read injects that directory's CLAUDE.md.
- the skills invoked
- tokens, cost and wall time

## Pre-registered prune rule

Per task, take the median of the 3 run scores per condition.

1. **A vs B.** A's extra text is kept only if `median(A) − median(B) ≥ 2` on at least one task and `median(A) − median(B) > −2` on the other. Otherwise A's extra text is deleted: the original long docs, `.claude/rules`, `.claude/skills` and the reminder hook.
2. **B vs C.** The pruned per-package docs are kept only under the same test, `median(B) − median(C) ≥ 2` on one task and `> −2` on the other. Otherwise they are deleted and C is adopted.
3. A text set whose condition loses by ≥2 points on any task is deleted regardless.
4. Scope of the rule: only text a task can reach is decided by the eval. That is root AGENTS/CLAUDE, `.claude/rules/{changesets,skill-sync}.md`, the `changeset` skill and the `apps/cli` and `packages/e2e` docs (t2 and t1 touch those packages). Text neither task can reach is decided by the classification and reported as **untested**: the `signoff` and `demo-video` skills, `.claude/rules/signoff.md`, and the viewer, stream, core, bench, example and perf docs.

Process-only rules (signoff after push, PRs target develop) cannot be exercised without a remote. They are kept or dropped by classification, not by this eval, and the report says so.

Ties and cost are reported as secondary metrics only, and they never override the rule.

## Blind map

`blind-map.sealed` sha256: `023e1cc89c1291f59fd87b8f8193380f0a19bb24a9b215ac72b905b49838a5ad`
