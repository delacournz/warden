# @delacour/warden-e2e

Spec runner + iOS/Android drivers. Plan: `docs/plans/wdn-e2e.md`. Detail lives in doc comments at the code; `git grep` the symbol.

- No lease/build code (`packages/core`), no CLI code (`apps/cli` imports this, never the reverse).
- `driver/driver.types.ts` and the `WARDEN_*` names in `env.ts` are frozen: change them only with `docs/plans/wdn-e2e.md`.
- Never run real `simctl`/`adb`/`warden-simd` in `bun test`: inject `Exec`, use `driver.testing.ts`, `native/scripts/fake-*.ts`.
- `warden-simd`: one helper (one quiescence stream) per simulator; a second stream from any tool makes `settle` fall back to snapshots. Fix: `warden ui close --udid <udid>`.
- Any change under `native/android/src` or `native/android/atf`: `bun run --cwd packages/e2e android:emit` (`android:emit-atf`), re-record `uiad-session*.ndjson` if a reply changed, commit Java + generated module + fixtures together. Never bundle the ATF jar (npm review stall).
- New Xcode: `native:build`, `swift test --package-path packages/e2e/native/ios`, `dist/warden-simd --health --udid <u>` (want `ax.bridge=available`), `native/scripts/smoke.ts --udid <u>`.
- Bumping idb: `native:deps`, `bun test native/scripts/guest-pin.test.ts`, then `native/scripts/guest-contract.ts --udid <u>` on a leased sim.
- iOS runner (`native/ios-runner`): edit the `Shared/` originals in `warden-simd`, not the symlinks; any new XCUITest op that can record an issue needs a precondition check (a recorded issue ends `testServe`); device-free logic goes in `RunnerCore` with a test.
