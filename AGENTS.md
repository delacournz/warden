# Warden

Bun + Turborepo TS monorepo: the `warden` CLI leases iOS sims, Android emulators, ports and app builds for agents. Scripts: root and workspace `package.json`. Tests, `tsc`, Biome, `scripts/signoff/repo-rules.test.ts` and `.claude/hooks/guard.ts` enforce the mechanical rules; this file holds only what they can't.

- Never shut down, erase or install on a device warden didn't create or lease (foreign = read-only).
- Errors cross APIs as `Result` / `AsyncResult` (`@delacour/warden-types/result`), not throws. Side effects (exec, clock, pid liveness, stdin, spawn) are injected; tests use a temp `WARDEN_HOME`.
- TDD: failing colocated `*.test.ts` first, then `bun test <path>`.
- A test or `tsc` that reads outside its workspace declares it in `turbo.jsonc` (`$TURBO_ROOT$/…` input), else turbo replays a stale green.
- Telemetry sends names only (never values, positionals, ids, paths, URLs). A new property changes `apps/cli/src/telemetry/properties.ts`, the CLI reference and `apps/docs/src/lib/privacy.ts` together.
- A user-visible CLI or spec-API change (command, flag, default, error code, env var, config key, `@delacour/warden-e2e` API, MCP tool) updates `skills/warden/` and the docs site (`apps/docs/content/docs`, rules in `apps/docs/AGENTS.md`) in the same change: the skill is how agents learn the CLI, the site is how people do.
- A change that ships (`apps/cli`, `packages/{core,e2e,perf,types,warden-api}`, `skills/warden`) adds `.changeset/<slug>.md` naming only `"@delacour/warden": patch|minor|major` (minor = new command/flag/API or changed default; major = removed/renamed or a passing spec now fails). User-facing bullets, present tense. `bun run changeset:check` verifies.
- PRs target `develop`. After opening one and after every push to it: `bun run signoff`. A red check is work to fix, never to skip.
