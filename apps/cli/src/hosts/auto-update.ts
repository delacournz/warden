import type { AsyncResult, Result } from "@delacour/warden-types/result";
import type { SelfInstall, SelfUpdateFailure, SupportedInstall } from "../update/self-update";
import type { RelayPolicy, UpdateReason, UpdateState, UpdateStateFrame } from "./relay-protocol";
import { newerThan, standing, type UpdateRecord } from "./update-record";

/**
 * When a runner updates itself. One updater lives as long as the uplink process, across redials. It looks for a newer
 * version (soon after it starts, every {@link CHECK_EVERY_MS}, and when a member claims a device), waits until nobody
 * uses the Mac, installs, and asks the process to restart: launchd starts the new version at the same path.
 *
 * - The relay only says whether to (`policy.autoUpdate`) and "now" (`update-now`). It never names a version.
 * - A running command or a held device is never ended. "Now", or {@link HOLD_AFTER_MS} of waiting, holds new member
 *   claims until the ones in use are over.
 * - A new version that cannot reach the relay is rolled back and not tried again.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

export const TICK_MS = 30_000;
export const FIRST_CHECK_MS = MINUTE_MS;
export const CHECK_EVERY_MS = 6 * HOUR_MS;
const CHECK_JITTER = 0.2;
/** a member's claim asks for a check, at most this often */
export const CLAIM_CHECK_EVERY_MS = HOUR_MS;
export const HOLD_AFTER_MS = 24 * HOUR_MS;
/** renewed every tick; a hold older than this means the uplink died */
const HOLD_MS = 4 * TICK_MS;
/** longer than an install may take: the download, the trial start and the package manager each have a time limit */
const INSTALL_HOLD_MS = 20 * MINUTE_MS;
const RETRY_MS = [HOUR_MS, 6 * HOUR_MS, 24 * HOUR_MS] as const;
export const MAX_STARTS = 3;
/** a new version gets this long to reach a relay that is up */
export const PROVE_MS = 10 * MINUTE_MS;

export type AutoUpdateDeps = {
	/** the version running now */
	current: string;
	install: SelfInstall;
	now: () => number;
	/** `Math.random`-like: spreads the checks of many runners */
	random: () => number;
	schedule: (fn: () => void, ms: number) => () => void;
	/** the newest version of this runner's channel */
	newest: () => Promise<Result<string>>;
	apply: (install: SupportedInstall, version: string) => Promise<Result<void, SelfUpdateFailure>>;
	/** true while anyone holds or waits for something on this Mac (`anyone`), or a member holds something (`members`) */
	inUse: (who: "anyone" | "members") => boolean;
	/** this process makes a golden simulator, which its restart would cut off */
	building: () => boolean;
	offHere: () => boolean;
	read: () => UpdateRecord;
	save: (record: UpdateRecord) => void;
	hold: (until: number | null) => void;
	/** the relay itself answers: only then is a new version that cannot connect to blame */
	relayUp: () => Promise<boolean>;
	/** end the process so that launchd starts it again */
	restart: () => void;
	log: (line: string) => void;
};

/** One uplink connection, as the updater sees it. */
export type UpdateLink = {
	send: (frame: UpdateStateFrame) => void;
	/** what runs on it now, direct dials included: `claim`s, which may only be waiting, and everything else */
	commands: () => { claims: number; others: number };
};

/** What the uplink tells the updater, and asks it. */
export type AutoUpdater = {
	/** the process is up: count a start of a new version, begin the timers. True = rolled back, restart is on its way */
	start: () => Promise<boolean>;
	/** a connection's `hello` went out; `link` is good until {@link AutoUpdater.disconnected} */
	connected: (link: UpdateLink) => void;
	disconnected: () => void;
	/** the relay's own `hello`: this version works */
	proven: () => void;
	/** the relay would not take this version. True = the update is to blame and was rolled back */
	refused: () => Promise<boolean>;
	policy: (policy: RelayPolicy) => void;
	updateNow: () => void;
	claimed: () => void;
	/** a new command may not start: the binary is being replaced */
	installing: () => boolean;
	/** a new version installs as soon as no golden simulator is being made: the next one waits for it */
	ready: () => boolean;
	/** no install or rollback is running: ending the process during one can leave half of a global install behind */
	settled: () => Promise<void>;
	stop: () => void;
};

export function createAutoUpdater(d: AutoUpdateDeps): AutoUpdater {
	let record = d.read();
	let auto: boolean | undefined;
	let busy = false;
	let stopped = false;
	let holding = false;
	let link: UpdateLink | undefined;
	let sent = "";
	let nextCheckAt = d.now() + FIRST_CHECK_MS;
	let replacing: Promise<void> = Promise.resolve();
	let cancelTick = () => {};
	let cancelProof = () => {};

	const save = (patch: Partial<UpdateRecord>) => {
		record = { ...record, ...patch };
		d.save(record);
	};

	const tell = () => {
		// a relay that never said `autoUpdate` does not know the frame
		if (link === undefined || auto === undefined) return;
		const frame: UpdateStateFrame = {
			t: "update-state",
			state: record.state,
			latest: record.latest,
			reason: record.reason,
		};
		const text = JSON.stringify(frame);
		if (text === sent) return;
		sent = text;
		link.send(frame);
	};

	const report = (state: UpdateState, reason: UpdateReason | null = null, patch: Partial<UpdateRecord> = {}) => {
		const changed = Object.entries({ state, reason, ...patch }).some(
			([key, value]) => Reflect.get(record, key) !== value
		);
		if (changed) save({ state, reason, ...patch });
		tell();
	};

	const setHold = (on: boolean) => {
		if (on || holding) d.hold(on ? d.now() + HOLD_MS : null);
		holding = on;
	};

	const newer = () => newerThan(record, d.current);

	/** Look for the newest version. False = no answer, and that is all there is to say for now. */
	const check = async (): Promise<boolean> => {
		nextCheckAt = d.now() + Math.round(CHECK_EVERY_MS * (1 + (2 * d.random() - 1) * CHECK_JITTER));
		const found = await d.newest();
		if (found.success) {
			const changed = found.data !== record.latest;
			save({ latest: found.data, checkedAt: d.now(), ...(changed ? { failures: 0, retryAt: null } : {}) });
			return true;
		}
		d.log(`could not check for an update: ${found.error}`);
		nextCheckAt = Math.min(nextCheckAt, d.now() + HOUR_MS);
		// a missed routine check is not worth a word: the last answer still stands
		if (!record.asked && record.checkedAt !== null) return true;
		report("failed", "registry-unreachable", { asked: false });
		return false;
	};

	const overdue = () => record.waitingSince !== null && d.now() - record.waitingSince >= HOLD_AFTER_MS;

	/** Asked for, or waited long enough: members' new claims wait, and only what members already run is waited for. */
	const emptying = () => record.asked || overdue();

	const inUse = (): boolean => {
		const commands = link?.commands() ?? { claims: 0, others: 0 };
		if (commands.others > 0) return true;
		// while emptying, a claim still waiting behind the hold would otherwise keep the runner in use forever
		return emptying() ? d.inUse("members") : commands.claims > 0 || d.inUse("anyone");
	};

	/** Run `job`, which replaces the binary, as what {@link AutoUpdater.settled} waits for. */
	const whole = async <T>(job: () => Promise<T>): Promise<T> => {
		const { promise, resolve } = Promise.withResolvers<void>();
		replacing = promise;
		try {
			return await job();
		} finally {
			resolve();
		}
	};

	/** `deps.apply`, where a throw (a full disk, say) is a failed install too: `busy` must never outlive it. */
	const apply = async (how: SupportedInstall, version: string): AsyncResult<void, SelfUpdateFailure> => {
		try {
			return await d.apply(how, version);
		} catch (e) {
			return { success: false, error: { reason: "install", message: e instanceof Error ? e.message : String(e) } };
		}
	};

	/** The binary was replaced: a record that cannot be written must not stop the restart. */
	const saveInstalled = (patch: Partial<UpdateRecord>) => {
		try {
			save(patch);
		} catch (e) {
			d.log(`could not write down the update: ${e instanceof Error ? e.message : String(e)}`);
		}
	};

	const install = async (how: SupportedInstall, version: string) => {
		if (stopped) return;
		d.hold(d.now() + INSTALL_HOLD_MS);
		holding = true;
		// asked again behind the hold: a claim may have come in since
		if (inUse() || d.building()) {
			setHold(emptying());
			return;
		}
		report("installing");
		busy = true;
		d.log(`updating ${d.current} → ${version}`);
		const done = await apply(how, version);
		if (done.success) {
			const pending = { from: d.current, to: version, starts: 0 };
			saveInstalled({ pending, asked: false, waitingSince: null, failures: 0, retryAt: null });
			d.log(`installed ${version}; restarting`);
			// `busy` stays set: nothing may start on a binary that was replaced
			d.restart();
			return;
		}
		busy = false;
		setHold(false);
		d.log(`the update to ${version} failed (${done.error.reason}): ${done.error.message}`);
		const failures = record.failures + 1;
		const wait = RETRY_MS[Math.min(failures, RETRY_MS.length) - 1] ?? HOUR_MS;
		// the wait starts over: a version that cannot be installed here must not hold members' claims at every retry
		report("failed", done.error.reason, { asked: false, failures, retryAt: d.now() + wait, waitingSince: null });
	};

	/** Why there is nothing to install, or undefined when there is. */
	const settled = (): { state: UpdateState; reason: UpdateReason | null } | undefined => {
		if (d.install.kind === "unsupported") return { state: "unsupported", reason: d.install.reason };
		if (d.offHere()) return { state: "off-on-host", reason: null };
		const now = standing(record, d.current);
		return now.state === "waiting" ? undefined : now;
	};

	const wanted = () => record.asked || auto === true;

	/** A failed install is not tried again yet, unless a person asks. */
	const backingOff = () => !record.asked && record.retryAt !== null && d.now() < record.retryAt;

	/** What {@link decide} would install now if no golden simulator were being made. */
	const installable = (): { how: SupportedInstall; version: string } | undefined => {
		const version = newer();
		if (settled() !== undefined || backingOff() || !wanted() || version === undefined || inUse()) return undefined;
		return d.install.kind === "unsupported" ? undefined : { how: d.install, version };
	};

	/** Decide once, from what is known now. */
	const decide = async () => {
		const done = settled();
		if (done !== undefined) {
			setHold(false);
			report(done.state, done.reason, { asked: false, waitingSince: null });
			return;
		}
		if (backingOff()) {
			tell();
			return;
		}
		report("waiting", null, { waitingSince: wanted() ? (record.waitingSince ?? d.now()) : null });
		setHold(wanted() && emptying());
		const next = installable();
		if (next !== undefined && !d.building()) await whole(() => install(next.how, next.version));
	};

	let running: Promise<void> | undefined;
	let again = false;
	/** one at a time; a call during one runs once more after it, so nothing asked for is lost */
	const step = (): Promise<void> => {
		if (stopped || busy) return Promise.resolve();
		if (running !== undefined) {
			again = true;
			return running;
		}
		running = (async () => {
			do {
				again = false;
				// off on this Mac, or no way to install: not even npm is asked
				const idle = d.install.kind === "unsupported" || d.offHere();
				const answered = idle || d.now() < nextCheckAt || (await check());
				if (answered && !stopped) await decide();
			} while (again && !stopped && !busy);
		})()
			.catch((e: unknown) => d.log(`update step failed: ${e instanceof Error ? e.message : String(e)}`))
			.finally(() => {
				running = undefined;
			});
		return running;
	};

	const tick = () => {
		void step().finally(() => {
			if (!stopped) cancelTick = d.schedule(tick, TICK_MS);
		});
	};

	/** Put the previous version back. False = it could not: this one goes on as it is. */
	const rollBack = async (): Promise<boolean> => {
		const { pending } = record;
		if (pending === null || d.install.kind === "unsupported") return false;
		d.log(`${pending.to} cannot reach the relay: going back to ${pending.from}`);
		busy = true;
		const back = await apply(d.install, pending.from);
		if (!back.success) {
			busy = false;
			d.log(`could not go back to ${pending.from}: ${back.error.message}`);
			return false;
		}
		saveInstalled({ pending: null, bad: pending.to, state: "failed", reason: "rolled-back", waitingSince: null });
		return true;
	};

	const prove = async () => {
		if (stopped || record.pending === null) return;
		if ((await d.relayUp()) && !stopped && record.pending !== null) {
			const back = await whole(async () => {
				const done = await rollBack();
				if (done) d.restart();
				return done;
			});
			if (back) return;
		}
		if (!stopped) cancelProof = d.schedule(() => void prove(), PROVE_MS);
	};

	return {
		start: async () => {
			d.hold(null);
			const { pending } = record;
			if (pending !== null && pending.to !== d.current) save({ pending: null });
			else if (pending !== null) {
				const starts = pending.starts + 1;
				save({ pending: { ...pending, starts } });
				if (starts > MAX_STARTS && (await rollBack())) return true;
				cancelProof = d.schedule(() => void prove(), PROVE_MS);
			}
			cancelTick = d.schedule(tick, FIRST_CHECK_MS);
			return false;
		},
		connected: (to) => {
			link = to;
			sent = "";
		},
		disconnected: () => {
			link = undefined;
		},
		proven: () => {
			if (record.pending === null || record.pending.to !== d.current) return;
			d.log(`now running ${d.current} (was ${record.pending.from})`);
			cancelProof();
			save({ pending: null, state: "current", reason: null });
		},
		refused: async () => record.pending?.to === d.current && (await rollBack()),
		policy: (policy) => {
			auto = policy.autoUpdate;
			void step();
		},
		updateNow: () => {
			save({ asked: true });
			// asked for by a person: look for the newest version, whatever failed before
			nextCheckAt = d.now();
			sent = "";
			void step();
		},
		claimed: () => {
			if (record.checkedAt !== null && d.now() - record.checkedAt < CLAIM_CHECK_EVERY_MS) return;
			nextCheckAt = Math.min(nextCheckAt, d.now());
			void step();
		},
		installing: () => busy,
		ready: () => {
			try {
				return !busy && installable() !== undefined;
			} catch (e) {
				// a store that cannot be read right now must not end the queue of builds that asks
				d.log(`could not tell whether an update is ready: ${e instanceof Error ? e.message : String(e)}`);
				return false;
			}
		},
		settled: () => replacing,
		stop: () => {
			stopped = true;
			cancelTick();
			cancelProof();
			if (!busy) setHold(false);
		},
	};
}
