import { describe, expect, test } from "bun:test";
import { ok, type Result } from "@delacour/warden-types/result";
import type { SelfInstall, SelfUpdateFailure } from "../update/self-update";
import {
	type AutoUpdateDeps,
	CHECK_EVERY_MS,
	createAutoUpdater,
	FIRST_CHECK_MS,
	HOLD_AFTER_MS,
	MAX_STARTS,
	PROVE_MS,
	TICK_MS,
} from "./auto-update";
import { createGoldenBuilder } from "./golden-builder";
import type { RelayPolicy, UpdateStateFrame } from "./relay-protocol";
import { NO_RECORD, type UpdateRecord } from "./update-record";

const HOUR = 3_600_000;
const policy = (autoUpdate?: boolean): RelayPolicy => ({
	t: "policy",
	maxDevices: null,
	maxMemPct: null,
	maxCpuPct: null,
	exclusive: false,
	...(autoUpdate === undefined ? {} : { autoUpdate }),
});

/** A Mac at 1.0.0 with 1.1.0 on npm, and a clock the test moves. */
function rig(o: { record?: Partial<UpdateRecord>; install?: SelfInstall; current?: string } = {}) {
	const world = {
		at: 1_000_000,
		newest: ok("1.1.0") as Result<string>,
		checks: 0,
		duringCheck: (): void | Promise<void> => {},
		applied: [] as string[],
		applyAnswer: ok(undefined) as Result<void, SelfUpdateFailure>,
		duringApply: (): void | Promise<void> => {},
		anyone: false,
		members: false,
		building: () => false,
		commands: { claims: 0, others: 0 },
		off: false,
		record: { ...NO_RECORD, ...o.record } as UpdateRecord,
		hold: null as number | null,
		onHold: () => {},
		relayUp: true,
		restarts: 0,
		saveFails: false,
		sent: [] as UpdateStateFrame[],
	};
	const timers: { at: number; fn: () => void; off: boolean }[] = [];
	const deps: AutoUpdateDeps = {
		current: o.current ?? "1.0.0",
		install: o.install ?? { kind: "binary" },
		now: () => world.at,
		random: () => 0.5,
		schedule: (fn, ms) => {
			const timer = { at: world.at + ms, fn, off: false };
			timers.push(timer);
			return () => {
				timer.off = true;
			};
		},
		newest: async () => {
			world.checks += 1;
			await world.duringCheck();
			return world.newest;
		},
		apply: async (_install, version) => {
			world.applied.push(version);
			await world.duringApply();
			return world.applyAnswer;
		},
		inUse: (who) => world.building() || world.members || (who === "anyone" && world.anyone),
		offHere: () => world.off,
		read: () => world.record,
		save: (record) => {
			if (world.saveFails) throw new Error("disk full");
			world.record = record;
		},
		hold: (until) => {
			world.hold = until;
			world.onHold();
		},
		relayUp: async () => world.relayUp,
		restart: () => {
			world.restarts += 1;
		},
		log: () => {},
	};
	const updater = createAutoUpdater(deps);
	const settle = async () => {
		for (let i = 0; i < 60; i++) await Promise.resolve();
	};
	/** move the clock, firing what falls due on the way */
	const pass = async (ms: number) => {
		const end = world.at + ms;
		for (;;) {
			const due = timers.filter((t) => !t.off && t.at <= end).sort((a, b) => a.at - b.at)[0];
			if (due === undefined) break;
			due.off = true;
			world.at = Math.max(world.at, due.at);
			due.fn();
			await settle();
		}
		world.at = end;
	};
	const connect = async (auto?: boolean) => {
		updater.connected({ send: (frame) => world.sent.push(frame), commands: () => world.commands });
		updater.policy(policy(auto));
		await settle();
	};
	const up = async (auto?: boolean) => {
		await updater.start();
		await connect(auto);
	};
	return { world, updater, pass, settle, up, connect, held: () => world.hold !== null && world.hold > world.at };
}

describe("a runner nobody uses", () => {
	test("checks soon after it starts, installs and restarts", async () => {
		const r = rig();
		await r.up(true);
		expect(r.world.checks).toBe(0);
		await r.pass(FIRST_CHECK_MS);
		expect(r.world.applied).toEqual(["1.1.0"]);
		expect(r.world.restarts).toBe(1);
		expect(r.world.record.pending).toEqual({ from: "1.0.0", to: "1.1.0", starts: 0 });
		expect(r.world.sent.map((f) => f.state)).toEqual(["current", "waiting", "installing"]);
	});

	test("up to date: says so, and asks npm again only hours later", async () => {
		const r = rig();
		r.world.newest = ok("1.0.0");
		await r.up(true);
		await r.pass(HOUR);
		expect(r.world.checks).toBe(1);
		expect(r.world.sent.at(-1)).toEqual({ t: "update-state", state: "current", latest: "1.0.0", reason: null });
		await r.pass(CHECK_EVERY_MS);
		expect(r.world.checks).toBe(2);
		expect(r.world.applied).toEqual([]);
	});

	test("never goes back to an older release", async () => {
		const r = rig({ current: "1.2.0-alpha.1" });
		await r.up(true);
		await r.pass(HOUR);
		expect(r.world.applied).toEqual([]);
	});

	test("turned off in the web app: reports the version waiting, installs nothing, then does once turned on", async () => {
		const r = rig();
		await r.up(false);
		await r.pass(HOLD_AFTER_MS * 2);
		expect(r.world.applied).toEqual([]);
		expect(r.world.sent.at(-1)).toMatchObject({ state: "waiting", latest: "1.1.0" });
		expect(r.held()).toBe(false);
		r.updater.policy(policy(true));
		await r.settle();
		expect(r.world.applied).toEqual(["1.1.0"]);
	});

	test("a relay that never says autoUpdate gets no frame and no update", async () => {
		const r = rig();
		await r.up();
		await r.pass(HOUR);
		expect(r.world.sent).toEqual([]);
		expect(r.world.applied).toEqual([]);
	});
});

describe("a runner in use", () => {
	test("waits for a held device, with no command running, and installs after its release", async () => {
		const r = rig();
		r.world.anyone = true;
		await r.up(true);
		await r.pass(HOUR);
		expect(r.world.applied).toEqual([]);
		expect(r.held()).toBe(false);
		r.world.anyone = false;
		await r.pass(TICK_MS);
		expect(r.world.applied).toEqual(["1.1.0"]);
	});

	test("waits for a running command", async () => {
		const r = rig();
		r.world.commands = { claims: 0, others: 1 };
		await r.up(true);
		await r.pass(HOUR);
		expect(r.world.applied).toEqual([]);
	});

	test("a claim that lands between the look and the hold stops the install, and the hold is let go", async () => {
		const r = rig();
		r.world.onHold = () => {
			if (r.world.hold !== null) r.world.members = true;
		};
		await r.up(true);
		await r.pass(FIRST_CHECK_MS);
		expect(r.world.applied).toEqual([]);
		expect(r.held()).toBe(false);
	});

	test("after a day of waiting it holds new claims, and still ends nothing", async () => {
		const r = rig();
		r.world.members = true;
		await r.up(true);
		await r.pass(HOLD_AFTER_MS - HOUR);
		expect(r.held()).toBe(false);
		await r.pass(2 * HOUR);
		expect(r.held()).toBe(true);
		expect(r.world.applied).toEqual([]);
		// the hold keeps being renewed, and a claim waiting behind it does not count as use
		await r.pass(HOUR);
		expect(r.held()).toBe(true);
		r.world.members = false;
		r.world.commands = { claims: 1, others: 0 };
		await r.pass(TICK_MS);
		expect(r.world.applied).toEqual(["1.1.0"]);
	});

	test("the hold outlives a slow install, and nothing starts during it", async () => {
		const r = rig();
		let during = { installing: false, hold: 0 };
		r.world.duringApply = () => {
			during = { installing: r.updater.installing(), hold: (r.world.hold ?? 0) - r.world.at };
		};
		await r.up(true);
		await r.pass(FIRST_CHECK_MS);
		expect(during.installing).toBe(true);
		expect(during.hold).toBeGreaterThan(10 * 60_000);
		expect(r.updater.installing()).toBe(true);
	});
});

describe("Update now", () => {
	test("works with automatic updates off, looks at npm at once, and holds new claims while members finish", async () => {
		const r = rig();
		r.world.members = true;
		await r.up(false);
		r.updater.updateNow();
		await r.settle();
		expect(r.world.checks).toBe(1);
		expect(r.held()).toBe(true);
		expect(r.world.applied).toEqual([]);
		r.world.members = false;
		await r.pass(FIRST_CHECK_MS);
		expect(r.world.applied).toEqual(["1.1.0"]);
	});

	test("does not wait for the Mac owner's own local sessions, which it cannot hold", async () => {
		const r = rig();
		r.world.anyone = true;
		await r.up(true);
		r.updater.updateNow();
		await r.settle();
		expect(r.world.applied).toEqual(["1.1.0"]);
	});

	test("always gets an answer, even when nothing changed: the relay clears the request on it", async () => {
		const r = rig();
		r.world.newest = ok("1.0.0");
		await r.up(true);
		await r.pass(HOUR);
		const before = r.world.sent.length;
		r.updater.updateNow();
		await r.settle();
		expect(r.world.sent.length).toBe(before + 1);
		expect(r.world.record.asked).toBe(false);
	});

	test("survives a restart while it waits", async () => {
		const r = rig({ record: { asked: true, latest: "1.1.0", checkedAt: 1 } });
		await r.up(false);
		expect(r.world.applied).toEqual(["1.1.0"]);
	});

	test("npm does not answer: says so and stops asking", async () => {
		const r = rig();
		r.world.newest = { success: false, error: "offline" };
		await r.up(true);
		r.updater.updateNow();
		await r.settle();
		expect(r.world.sent.at(-1)).toMatchObject({ state: "failed", reason: "registry-unreachable" });
		expect(r.world.record.asked).toBe(false);
	});
});

describe("a queue of golden builds", () => {
	const PROFILES = ["iphone-17", "iphone-air", "ipad-pro"];

	/** The updater and the builder, each asking the other as the uplink wires them, with every model queued. */
	async function queued(auto: boolean) {
		const r = rig();
		const started: string[] = [];
		const ends: Array<() => void> = [];
		const naps: Array<() => void> = [];
		const builder = createGoldenBuilder({
			inventory: async () =>
				ok({ models: PROFILES.map((profile) => ({ profile, name: "iPhone 17", os: "26.5" })), created: [] }),
			build: (profile) => {
				started.push(profile);
				return new Promise((resolve) => ends.push(() => resolve(ok(undefined))));
			},
			abandon: async () => {},
			paused: r.updater.draining,
			sleep: () => new Promise((resolve) => naps.push(resolve)),
			log: () => {},
		});
		r.world.building = builder.busy;
		await r.up(auto);
		for (const profile of PROFILES) builder.build(profile);
		await r.settle();
		const finish = async () => {
			ends.shift()?.();
			await r.settle();
		};
		const wake = async () => {
			naps.shift()?.();
			await r.settle();
		};
		return { ...r, started, finish, wake };
	}

	test("Update now waits for the build going on, not for the ones behind it", async () => {
		const r = await queued(true);
		r.updater.updateNow();
		await r.settle();
		expect(r.held()).toBe(true);
		expect(r.world.applied).toEqual([]);
		await r.finish();
		await r.pass(FIRST_CHECK_MS);
		expect(r.world.applied).toEqual(["1.1.0"]);
		expect(r.started).toEqual(["iphone-17"]);
	});

	test("none begins while Update now still looks for the newest version", async () => {
		const r = await queued(true);
		const lookup = Promise.withResolvers<void>();
		r.world.duringCheck = () => lookup.promise;
		r.updater.updateNow();
		await r.finish();
		expect(r.started).toEqual(["iphone-17"]);
		lookup.resolve();
		await r.settle();
		expect(r.world.applied).toEqual(["1.1.0"]);
		expect(r.started).toEqual(["iphone-17"]);
	});

	test("so does an update that has waited a day", async () => {
		const r = await queued(true);
		await r.pass(HOLD_AFTER_MS + HOUR);
		expect(r.held()).toBe(true);
		await r.finish();
		await r.pass(TICK_MS);
		expect(r.world.applied).toEqual(["1.1.0"]);
		expect(r.started).toEqual(["iphone-17"]);
	});

	test("goes on while an update holds no claims: one that only waits, or is turned off", async () => {
		for (const auto of [true, false]) {
			const r = await queued(auto);
			await r.pass(HOUR);
			expect(r.world.sent.at(-1)).toMatchObject({ state: "waiting" });
			await r.finish();
			expect(r.started).toEqual(["iphone-17", "iphone-air"]);
		}
	});

	test("goes on after an update that failed", async () => {
		const r = await queued(true);
		r.world.applyAnswer = { success: false, error: { reason: "preflight", message: "x" } };
		r.updater.updateNow();
		await r.settle();
		await r.finish();
		await r.pass(FIRST_CHECK_MS);
		expect(r.world.applied).toHaveLength(1);
		expect(r.held()).toBe(false);
		await r.wake();
		expect(r.started).toEqual(["iphone-17", "iphone-air"]);
	});
});

describe("turned off on the Mac", () => {
	test("does not even ask npm, until it is turned on again", async () => {
		const r = rig();
		r.world.off = true;
		await r.up(true);
		await r.pass(CHECK_EVERY_MS * 2);
		r.updater.claimed();
		r.updater.updateNow();
		await r.settle();
		expect(r.world.checks).toBe(0);
		expect(r.world.sent.at(-1)).toMatchObject({ state: "off-on-host" });
		r.world.off = false;
		await r.pass(TICK_MS);
		expect(r.world.checks).toBe(1);
	});

	test("beats the web app, Update now included", async () => {
		const r = rig();
		r.world.off = true;
		await r.up(true);
		r.updater.updateNow();
		await r.pass(HOUR);
		expect(r.world.applied).toEqual([]);
		expect(r.world.sent.at(-1)).toMatchObject({ state: "off-on-host" });
	});
});

describe("an install warden cannot replace", () => {
	test("is reported with the reason", async () => {
		const r = rig({ install: { kind: "unsupported", reason: "not-writable" } });
		await r.up(true);
		await r.pass(HOUR);
		expect(r.world.applied).toEqual([]);
		expect(r.world.sent.at(-1)).toMatchObject({ state: "unsupported", reason: "not-writable" });
		// nothing it could do with the answer
		expect(r.world.checks).toBe(0);
	});
});

describe("a failed update", () => {
	const fails: Result<void, SelfUpdateFailure> = { success: false, error: { reason: "preflight", message: "x" } };

	test("tries again after 1 h, then 6 h, and lets claims in meanwhile", async () => {
		const r = rig();
		r.world.applyAnswer = fails;
		await r.up(true);
		await r.pass(FIRST_CHECK_MS);
		expect(r.world.sent.at(-1)).toMatchObject({ state: "failed", reason: "preflight" });
		expect(r.updater.installing()).toBe(false);
		expect(r.held()).toBe(false);
		await r.pass(HOUR - TICK_MS);
		expect(r.world.applied).toHaveLength(1);
		await r.pass(2 * TICK_MS);
		expect(r.world.applied).toHaveLength(2);
		await r.pass(5 * HOUR);
		expect(r.world.applied).toHaveLength(2);
		await r.pass(HOUR + TICK_MS);
		expect(r.world.applied).toHaveLength(3);
		expect(r.world.restarts).toBe(0);
	});

	test("a retry on a runner in use waits its own day before it holds claims", async () => {
		const r = rig({ record: { waitingSince: 1_000_000 - HOLD_AFTER_MS } });
		r.world.applyAnswer = fails;
		await r.up(true);
		await r.pass(FIRST_CHECK_MS);
		expect(r.world.sent.at(-1)).toMatchObject({ state: "failed" });
		r.world.members = true;
		await r.pass(2 * HOUR);
		expect(r.world.sent.at(-1)).toMatchObject({ state: "waiting" });
		expect(r.held()).toBe(false);
		await r.pass(HOLD_AFTER_MS);
		expect(r.held()).toBe(true);
	});

	test("an install that throws is a failed one: the runner takes commands again and tries later", async () => {
		const r = rig();
		r.world.duringApply = () => {
			throw new Error("disk full");
		};
		await r.up(true);
		await r.pass(FIRST_CHECK_MS);
		expect(r.updater.installing()).toBe(false);
		expect(r.held()).toBe(false);
		expect(r.world.sent.at(-1)).toMatchObject({ state: "failed", reason: "install" });
		r.world.duringApply = () => {};
		await r.pass(HOUR + TICK_MS);
		expect(r.world.applied).toHaveLength(2);
		expect(r.world.restarts).toBe(1);
	});

	test("a store that cannot be written never leaves the runner refusing commands, and an install that is in restarts", async () => {
		const r = rig();
		await r.up(true);
		r.world.saveFails = true;
		await r.pass(FIRST_CHECK_MS);
		expect(r.updater.installing()).toBe(false);
		const late = rig();
		late.world.duringApply = () => {
			late.world.saveFails = true;
		};
		await late.up(true);
		await late.pass(FIRST_CHECK_MS);
		expect(late.world.restarts).toBe(1);
	});

	test("Update now tries at once", async () => {
		const r = rig();
		r.world.applyAnswer = fails;
		await r.up(true);
		await r.pass(FIRST_CHECK_MS);
		r.world.applyAnswer = ok(undefined);
		r.updater.updateNow();
		await r.settle();
		expect(r.world.restarts).toBe(1);
	});
});

describe("proving a new version", () => {
	const pending = { from: "1.0.0", to: "1.1.0", starts: 0 };
	const updated = (starts = 0) =>
		rig({ current: "1.1.0", record: { latest: "1.1.0", checkedAt: 1, pending: { ...pending, starts } } });

	test("the relay's hello settles it", async () => {
		const r = updated();
		expect(await r.updater.start()).toBe(false);
		await r.connect(true);
		r.updater.proven();
		await r.pass(PROVE_MS * 2);
		expect(r.world.record.pending).toBeNull();
		expect(r.world.applied).toEqual([]);
	});

	test("one that keeps crashing goes back, and is not installed again until a newer one is out", async () => {
		const r = updated(MAX_STARTS);
		expect(await r.updater.start()).toBe(true);
		expect(r.world.applied).toEqual(["1.0.0"]);
		expect(r.world.record).toMatchObject({ bad: "1.1.0", pending: null });

		const back = rig({ record: r.world.record });
		await back.up(true);
		await back.pass(HOUR);
		expect(back.world.applied).toEqual([]);
		expect(back.world.sent.at(-1)).toMatchObject({ state: "failed", reason: "rolled-back" });
		back.world.newest = ok("1.1.1");
		await back.pass(CHECK_EVERY_MS);
		expect(back.world.applied).toEqual(["1.1.1"]);
	});

	test("one that never connects goes back only when the relay itself is up", async () => {
		const r = updated();
		r.world.relayUp = false;
		await r.updater.start();
		await r.pass(PROVE_MS * 3);
		expect(r.world.applied).toEqual([]);
		r.world.relayUp = true;
		await r.pass(PROVE_MS);
		expect(r.world.applied).toEqual(["1.0.0"]);
		expect(r.world.restarts).toBe(1);
	});

	test("one the relay refuses goes back; a refusal with no update behind it does not", async () => {
		const r = updated();
		await r.updater.start();
		expect(await r.updater.refused()).toBe(true);
		const plain = rig();
		await plain.updater.start();
		expect(await plain.updater.refused()).toBe(false);
	});

	test("a relay that refuses while the update is still going in does not undo it: it never ran", async () => {
		const r = rig({ record: { pending: { from: "1.0.0", to: "1.1.0", starts: 0 } } });
		expect(await r.updater.refused()).toBe(false);
		expect(r.world.applied).toEqual([]);
	});

	test("a rollback that throws leaves this version running too", async () => {
		const r = updated(MAX_STARTS);
		r.world.duringApply = () => {
			throw new Error("disk full");
		};
		expect(await r.updater.start()).toBe(false);
		expect(r.updater.installing()).toBe(false);
	});

	test("a rollback that fails leaves this version running", async () => {
		const r = updated(MAX_STARTS);
		r.world.applyAnswer = { success: false, error: { reason: "registry-unreachable", message: "x" } };
		expect(await r.updater.start()).toBe(false);
		expect(r.updater.installing()).toBe(false);
	});
});

describe("ending the process", () => {
	test("settled waits for the install that is running, its record included", async () => {
		const r = rig();
		const gate = Promise.withResolvers<void>();
		r.world.duringApply = () => gate.promise;
		await r.up(true);
		await r.pass(FIRST_CHECK_MS);
		r.updater.stop();
		let over = false;
		const settled = r.updater.settled().then(() => {
			over = true;
		});
		await r.settle();
		expect(over).toBe(false);
		gate.resolve();
		await settled;
		expect(r.world.record.pending).toMatchObject({ to: "1.1.0" });
	});

	test("with no install running it is settled at once, and none starts after stop", async () => {
		const r = rig();
		await r.up(true);
		r.updater.updateNow();
		r.updater.stop();
		await r.updater.settled();
		await r.settle();
		expect(r.world.applied).toEqual([]);
	});
});

describe("a member's claim", () => {
	test("asks for a check, at most once an hour", async () => {
		const r = rig();
		r.world.newest = ok("1.0.0");
		await r.up(true);
		r.updater.claimed();
		await r.settle();
		r.updater.claimed();
		await r.settle();
		expect(r.world.checks).toBe(1);
		await r.pass(HOUR);
		r.updater.claimed();
		await r.settle();
		expect(r.world.checks).toBe(2);
	});
});
