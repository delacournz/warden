import { appendFileSync, writeFileSync } from "node:fs";
import type { AxWedgeState } from "../../driver/ax-wedge";
import { noteBridgeStall } from "../../driver/bridge-stall";
import { el, type FakeDriver, fakeDriver, snapshotOf } from "../../driver/driver.testing";
import type { DriverResult } from "../../driver/driver.types";
import { driverError } from "../../driver/errors";
import { noteSpanDetail } from "../../driver/span-detail";
import { defaultFixtureFactory } from "../../fixtures";
import {
	setDefaultDriverFactory,
	setDefaultFixtureFactory,
	setDefaultHidRecovery,
	setDefaultNativeLog,
} from "../../session";

/** Appends one line to `$FIXTURE_LOG` (the runner test reads it back to assert ordering). */
export function fixtureLog(line: string): void {
	const path = process.env.FIXTURE_LOG;
	if (path !== undefined && path !== "") appendFileSync(path, `${line}\n`);
}

/**
 * The fake device of this process, for specs that assert on driver calls. `axWedge` set: the driver offers the iOS
 * helper's wedge check and answers this state (a `recovering` one finishes on the next ask).
 */
export const fake: { driver: FakeDriver | undefined; axWedge?: AxWedgeState } = { driver: undefined };

setDefaultNativeLog(undefined);
// the fake sim reboot only records the commands it would have run
setDefaultHidRecovery({
	exec: async (cmd) => {
		fixtureLog(`exec ${cmd.join(" ")}`);
		return { exitCode: 0, stdout: "", stderr: "" };
	},
});
setDefaultDriverFactory(async (env) => {
	fake.driver = fakeDriver({
		platform: env.platform,
		id: env.udid,
		screens: [snapshotOf([el("button", { label: "Sign in", id: "sign-in" }), el("text", { label: "Welcome" })])],
		onCall(call) {
			if (call.method === "screenshot" && call.opts?.path !== undefined) writeFileSync(call.opts.path, "PNG");
			// a helper that read every snapshot on ax after a cold bridge stall (what the iOS driver notes on the span)
			if (call.method === "snapshot" && process.env.FIXTURE_BRIDGE_STALL === "1") {
				noteSpanDetail("backend", "ax");
				noteSpanDetail("fallback", "the axbridge guest did not answer within 12000 ms");
				noteBridgeStall({ stage: "read", readMs: 12001, deadlineMs: 12000, guestAgeMs: 800, cold: true, probes: 1 });
			}
			return undefined;
		},
	});
	const axWedge = async (): DriverResult<AxWedgeState> => {
		const state = fake.axWedge ?? { restarts: 0, maxRestarts: 1, recovering: false };
		fixtureLog(`axWedge restarts=${state.restarts} recovering=${state.recovering}`);
		if (state.recovering)
			fake.axWedge = { ...state, recovering: false, last: { outcome: "restarted", agoMs: 5, ms: 2100 } };
		return { success: true, data: state };
	};
	if (process.env.FIXTURE_AX_WEDGE === "1") Object.assign(fake.driver, { axWedge });
	// a host's driver reads the device log there: `FIXTURE_DEVICE_LOG` = `ok`, or `old` for a host without the request
	const deviceLog = async () =>
		process.env.FIXTURE_DEVICE_LOG === "old"
			? { success: false, error: driverError("E_BAD_REQUEST", "unknown op `nativeLog.window`") }
			: { success: true, data: { log: "host log\n", reports: [], tail: ["error from the host"], problems: [] } };
	if (process.env.FIXTURE_DEVICE_LOG !== undefined) Object.assign(fake.driver, { deviceLog });
	return { success: true, data: fake.driver };
});

// the real app / device / screen over the fake driver; only the optional context log is added
setDefaultFixtureFactory(async (ctx) => {
	if (process.env.FIXTURE_LOG_CTX === "1") {
		fixtureLog(`ctx ${ctx.launch} action=${ctx.actionTimeoutMs} assertion=${ctx.assertionTimeoutMs}`);
	}
	return defaultFixtureFactory(ctx);
});
