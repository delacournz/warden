# @delacour/warden (apps/cli)

Entry `src/cli.ts` → lazy `commands/registry.ts`. Facts about files, flags, timeouts, signatures: read the code.

- Cold start is a feature (hook, heartbeat, claim, release, gc, ui run on every agent call). Import zod, ora, @clack, typescript, `packages/e2e`, device drivers dynamically, where the work happens. Add the new hot path to `startup.test.ts`.
- stdout = data only (`--json` = one document). Titles, glyphs, notices, errors go to stderr through `output.ts`.
- No top-level `await` in the CLI import graph (bytecode bundles as CommonJS).
- Prompt only when `ui.interactive` and no `--yes`; else fail naming the flag. Hooks and `warden hook` never prompt and never block a tool (exit 0).
- Side effects (exec, clock, stdin, spawn, git facts) go through `CommandContext`; tests inject them.
- Validate option values in the action: `reportError(ctx, "<cmd>", msg)`, return 1.
- `--json` contracts: bump a version only for a breaking change; keep the old schema file.
- Telemetry: only `properties.ts` may leave the machine. Automated/background commands go in `NEVER_COUNTED`, never-returning ones in `LONG_RUNNING`.
- Resident helpers (`helper.ts` `HelperKind`: simd, android host, ios runner): never run two beside each other; a stale one is stopped and replaced, never joined.
