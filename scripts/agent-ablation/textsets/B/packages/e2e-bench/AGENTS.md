# @delacour/warden-e2e-bench

Parity benchmark (plan `docs/plans/wdn-bench.md`, usage `README.md`). Private.

- Every suite encodes the same retries as `apps/example/e2e/helpers/steps.ts` so no framework gets an easier test; gaps a framework cannot express go in `README.md`, never papered over.
- Stop `warden-simd` before any other framework runs, and other daemons before warden (two AX clients on one sim collide).
- Refresh `baselines/*.json` only from a new EAS run of the pinned bench app, never a laptop run; one EAS VM varies +-8 %, use >= 2 runs.
- CPU numbers: judge frameworks on `RepResult.resources.cpuSeconds` (timed window, warm median) only; the sampler's bias notes live in `src/harness/sampler.ts` (to be moved there).
