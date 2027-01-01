import type { GoldenInventory } from "@delacour/warden-core/golden/golden-inventory";
import { type AsyncResult, err } from "@delacour/warden-types/result";
import {
	GOLDEN_LIST_MAX,
	type GoldenReason,
	type HostGolden,
	isModelName,
	isStatModel,
	isStatOs,
	type RelayControl,
} from "./relay-protocol";

/**
 * Builds the goldens the web app asks this runner for, one at a time, and says how each is doing. The queue is in memory
 * only: the server keeps what was asked for and asks again on the next connection.
 */

export type GoldenBuilderDeps = {
	/** what is here now; read again after each build, so it must see an Xcode installed since */
	inventory: () => AsyncResult<GoldenInventory>;
	build: (profile: string) => AsyncResult<unknown>;
	/** delete what the build going on has made so far */
	abandon: () => Promise<void>;
	/** warden is being replaced, which ends this process: a build started now would be cut off */
	paused: () => boolean;
	/** an update waits only for the build going on: it installs before the next one begins */
	updateReady: () => boolean;
	sleep: (ms: number) => Promise<void>;
	/** this machine's own log: the relay never gets a build's error text */
	log: (line: string) => void;
};

/** What the uplink tells the builder. One builder outlives every redial, and so do its builds. */
export type GoldenBuilder = {
	connected: (send: (frame: RelayControl) => void) => void;
	disconnected: () => void;
	/** `golden-list` */
	list: () => void;
	/** `golden-build` */
	build: (profile: string) => void;
	/** a build is going on or about to begin: warden may not be replaced now. Never true together with `paused` */
	busy: () => boolean;
	/** the process ends: begin nothing more, and leave no half-built simulator running */
	stop: () => Promise<void>;
};

const PAUSED_POLL_MS = 10_000;
/** Under the 120 s the service gets to exit. */
const ABANDON_MAX_MS = 60_000;

/** The fixed word the relay gets for a failed build's error. */
export function goldenReason(error: string): GoldenReason {
	if (/no space left|disk (?:is )?full|ENOSPC/i.test(error)) return "disk-full";
	if (/did not finish (?:with)?in |timed out/i.test(error)) return "timeout";
	return "build";
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** A throw is a failed Result: one bad read or build must not end the uplink. */
async function settled<T>(run: () => AsyncResult<T>): AsyncResult<T> {
	try {
		return await run();
	} catch (e) {
		return err(message(e));
	}
}

export function createGoldenBuilder(d: GoldenBuilderDeps): GoldenBuilder {
	const waiting: string[] = [];
	const failed = new Map<string, GoldenReason>();
	let creating: string | undefined;
	let here: GoldenInventory | undefined;
	let send: ((frame: RelayControl) => void) | undefined;
	/** this connection's relay sent a `golden-list`, so it knows `golden-state` */
	let asked = false;
	let working = false;
	let busy = false;
	let reads = 0;
	let newest = 0;

	const goldens = (created: readonly string[]): HostGolden[] => {
		const byProfile = new Map<string, HostGolden>();
		for (const [profile, reason] of failed) byProfile.set(profile, { profile, state: "failed", reason });
		for (const profile of created) byProfile.set(profile, { profile, state: "created", reason: null });
		for (const profile of waiting) byProfile.set(profile, { profile, state: "waiting", reason: null });
		if (creating) byProfile.set(creating, { profile: creating, state: "creating", reason: null });
		return [...byProfile.values()].filter(({ profile }) => isStatModel(profile)).slice(0, GOLDEN_LIST_MAX);
	};

	const report = () => {
		if (!asked || !here) return;
		send?.({
			t: "golden-state",
			goldens: goldens(here.created),
			models: here.models
				.filter(({ profile, name, os }) => isStatModel(profile) && isModelName(name) && isStatOs(os))
				.slice(0, GOLDEN_LIST_MAX),
		});
	};

	const refresh = async (): Promise<GoldenInventory | undefined> => {
		reads += 1;
		const nth = reads;
		const read = await settled(d.inventory);
		// a slow read that began before a build ended must not undo what a later one saw
		if (read.success && nth > newest) {
			newest = nth;
			here = read.data;
		}
		if (!read.success) d.log(`golden simulators could not be read: ${read.error}`);
		return read.success ? read.data : undefined;
	};

	const fail = (profile: string, reason: GoldenReason) => {
		failed.delete(profile);
		failed.set(profile, reason);
		const oldest = failed.keys().next().value;
		if (failed.size > GOLDEN_LIST_MAX && oldest !== undefined) failed.delete(oldest);
	};

	const buildOne = async (profile: string) => {
		const now = await refresh();
		if (now?.created.includes(profile)) return;
		if (!now?.models.some((model) => model.profile === profile)) {
			fail(profile, now ? "unsupported" : "build");
			return;
		}
		creating = profile;
		report();
		d.log(`building the golden simulator ${profile}`);
		const built = await settled(() => d.build(profile));
		if (!built.success) fail(profile, goldenReason(built.error));
		d.log(
			built.success ? `golden simulator ${profile} is ready` : `golden simulator ${profile} failed: ${built.error}`
		);
		await refresh();
	};

	const work = async () => {
		if (working) return;
		working = true;
		for (let profile = waiting[0]; profile !== undefined; profile = waiting[0]) {
			if (d.paused() || d.updateReady()) {
				await d.sleep(PAUSED_POLL_MS);
				continue;
			}
			// whatever goes wrong, say a log on a full disk, the next one still gets its turn
			busy = true;
			await buildOne(profile).catch(() => fail(profile, "build"));
			busy = false;
			creating = undefined;
			waiting.shift();
			report();
		}
		working = false;
	};

	return {
		connected: (link) => {
			send = link;
			asked = false;
		},
		disconnected: () => {
			send = undefined;
			asked = false;
		},
		list: () => {
			asked = true;
			void refresh().then(report);
		},
		build: (profile) => {
			if (waiting.includes(profile) || waiting.length >= GOLDEN_LIST_MAX) return;
			failed.delete(profile);
			waiting.push(profile);
			report();
			void work();
		},
		busy: () => busy,
		stop: async () => {
			waiting.length = 0;
			if (creating) await Promise.race([d.abandon(), d.sleep(ABANDON_MAX_MS)]);
		},
	};
}
