import { afterEach, describe, expect, test } from "bun:test";
import { type TestContext, testContext } from "../testing";
import { RECONNECT_DELAYS_MS, waitForRunner } from "./reconnect";

const OFFLINE =
	"HOST_UNREACHABLE: mac: the runner is offline: start it again on that Mac (warden host service start), or pick another with warden host ls";
const SESSION = "HOST_AUTH: mac: your session has expired: run warden login";

let ctx: TestContext | undefined;
afterEach(() => {
	ctx?.cleanup();
	ctx = undefined;
});

function setup(answers: Array<string | undefined>) {
	const slept: number[] = [];
	ctx = testContext([], {
		sleep: async (ms) => {
			slept.push(ms);
		},
	});
	let probes = 0;
	const probe = async () => {
		const error = answers[Math.min(probes++, answers.length - 1)];
		return error === undefined ? ({ success: true, data: undefined } as const) : ({ success: false, error } as const);
	};
	return { ctx, slept, probe, probes: () => probes };
}

describe("waitForRunner", () => {
	test("waits before each probe and is back once the runner answers", async () => {
		const t = setup([OFFLINE, OFFLINE, undefined]);
		expect(await waitForRunner(t.ctx, { probe: t.probe, leaseAlive: () => true })).toBe("back");
		expect(t.slept).toEqual(RECONNECT_DELAYS_MS.slice(0, 3));
	});

	test("gives up after the last delay", async () => {
		const t = setup([OFFLINE]);
		expect(await waitForRunner(t.ctx, { probe: t.probe, leaseAlive: () => true })).toBe("gave_up");
		expect(t.probes()).toBe(RECONNECT_DELAYS_MS.length);
	});

	test("a failure waiting can't fix ends it at once", async () => {
		const t = setup([SESSION]);
		expect(await waitForRunner(t.ctx, { probe: t.probe, leaseAlive: () => true })).toBe("gave_up");
		expect(t.probes()).toBe(1);
	});

	test("a lease that ends meanwhile stops it without a probe", async () => {
		const t = setup([undefined]);
		expect(await waitForRunner(t.ctx, { probe: t.probe, leaseAlive: () => false })).toBe("lease_gone");
		expect(t.probes()).toBe(0);
	});

	test("Ctrl-C ends the wait without sitting out the delay", async () => {
		const t = setup([OFFLINE]);
		t.ctx.sleep = () => new Promise(() => undefined);
		const stop = new AbortController();
		const wait = waitForRunner(t.ctx, { probe: t.probe, leaseAlive: () => true, signal: stop.signal });
		stop.abort();
		expect(await wait).toBe("stopped");
		expect(t.probes()).toBe(0);
	});
});
