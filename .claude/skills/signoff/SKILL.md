---
name: signoff
description: Sign off the current PR into develop by running this repo's local CI (`bun run signoff`), which runs the checks the diff needs and writes the `signoff` commit statuses branch protection requires. Use right after `gh pr create`, after every push to a branch with an open PR, after Update branch / rebase, when a PR is blocked on a missing or red `signoff` status, or before calling a PR ready to merge. Covers preflight, the dry-run plan, fixing a failing check, the CI escape hatch for checks this machine cannot run, and how to verify the status landed.
---

# signoff

`bun run signoff` is the gate for PRs into `develop`: it checks the diff, runs every applicable check, writes the `signoff` status and posts one report comment. A status binds to a SHA: every push, rebase or Update branch drops it, so run again. Flags: usage line in `scripts/signoff/signoff.ts` (`parseArgs`).

## 1. Run

- Preflight (clean tree, HEAD pushed, PR open) is enforced by the script and stops with a message; fix what it says, never work around it.
- Changeset needed? `bun run changeset:check` (also a signoff check). Add it, commit, push first: a later changeset is a new SHA.
- `bun run signoff -- --dry-run` previews which checks run and which skip. A skip must mean no file matched, never "slow".
- `bun run signoff`. Exit 0 + `signed off <sha> on PR #N` = done.
- `--only` / `--skip` never write the umbrella; they do not make a PR mergeable.

## 2. A check failed

Fix the source, never the check: no `--no-verify`, skipped test, loosened type or `biome-ignore` on a real finding. Re-run the failing check alone for clean output, fix, commit (describing the fix), push, run again on the new SHA.

Stop and report, PR left unsigned, when: 3 failed attempts on one check; the fix needs a user decision (behaviour change, dependency bump) or reaches outside the PR; the failure is environmental; it is flaky (green on re-run with no change: say so, do not call it settled).

## 3. A check cannot run here

No Xcode for `native`, no bench dir for `cpu-guard`: dispatch CI, which runs the same checks and writes the same statuses. It runs the branch's code: review a fork's diff first. Then wait; do not pair `--skip` with it expecting the umbrella.

```bash
gh workflow run ci --ref "$(git branch --show-current)" -f signoff-sha="$(git rev-parse HEAD)"
```

Never on `develop` or `main` (every job skips there).

## 4. Verify, report

```bash
gh pr view --json headRefOid,statusCheckRollup --jq '{head: .headRefOid, signoff: [.statusCheckRollup[] | select(.context != null and (.context | startswith("signoff"))) | {context, state}]}'
```

`signoff` SUCCESS and `head` == `git rev-parse HEAD`, else not done. Never call a PR ready or mergeable before that. Report: PR number, short SHA, checks run, checks skipped with reasons, anything still blocking. The script already posted the report comment; post no second one.
