/**
 * The one switch for capacity admission: the RAM / CPU budget and memory-pressure gate that holds and queues claims.
 *
 * Off on purpose, for every caller (local, ssh and relay), until the capacity model is fixed and improved. Nothing
 * was removed. The figures `warden capacity`, `warden queue` and a runner's `stat` report are still computed, with `enforced: false`; a runner's own policy (device cap, RAM / CPU ceilings,
 * exclusive use, `hosts/policy.ts`) is separate and still applies.
 *
 * To bring it back set this to `true`: `WARDEN_CAPACITY=on` opts in again and relay channels force it on again
 * (`RELAY_CHANNEL_ENV`). Tests under `skipIf(!CAPACITY_ADMISSION_ENABLED)` then run. The tests that fail pin the off
 * state: revert the pinned values (the relay env `"off"`, `enforced: false`, the note below) to on, and drop the tests
 * named "while admission is switched off". Undo the "turned off in this version" notes in the docs and the skill, the
 * `--max` / `--wait` / `--priority` / `queue` help, and the landing page's devices, queue and "every device is busy" copy.
 *
 * This module imports nothing, so the light host commands can read it.
 */
export const CAPACITY_ADMISSION_ENABLED: boolean = false;

/** What the `not enforced` lines of `warden capacity` and `warden queue` say about turning limits on. */
export const CAPACITY_OPT_IN_NOTE = CAPACITY_ADMISSION_ENABLED
	? "WARDEN_CAPACITY=on enforces them"
	: "turned off in this version of warden, WARDEN_CAPACITY=on is ignored";
