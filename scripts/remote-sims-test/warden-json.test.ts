import { describe, expect, test } from "bun:test";
import { claimedLeaseIds, deviceLeases, errorSummary, leaseLabel, summarizeWhoami } from "./warden-json";

describe("errorSummary", () => {
	test("reads the --json failure envelope as 'code: message'", () => {
		expect(errorSummary({ error: { code: "credits_exhausted", message: "out of credit" } })).toBe(
			"credits_exhausted: out of credit"
		);
		expect(errorSummary({ error: { message: "only a message" } })).toBe("only a message");
	});

	test("no envelope is undefined", () => {
		expect(errorSummary({ leases: [] })).toBeUndefined();
		expect(errorSummary(undefined)).toBeUndefined();
	});
});

describe("claimedLeaseIds", () => {
	test("reads leases[].leaseId from claim --json", () => {
		const doc = { leases: [{ leaseId: "l1", remote: true }, { leaseId: "l2" }], remoteIds: ["r1"] };
		expect(claimedLeaseIds(doc)).toEqual(["l1", "l2"]);
	});

	test("anything else is no leases", () => {
		expect(claimedLeaseIds(null)).toEqual([]);
		expect(claimedLeaseIds({ leases: "nope" })).toEqual([]);
		expect(claimedLeaseIds({ leases: [{ id: 1 }] })).toEqual([]);
	});
});

describe("deviceLeases", () => {
	const doc = {
		leases: [
			{
				id: "r1",
				resource: { kind: "remote-device", platform: "ios", id: "dev-9", name: "iPhone 17" },
				state: "alive",
				label: "cloud-test",
			},
			{ id: "p1", resource: { kind: "port", port: 8081 }, state: "alive" },
			{
				id: "d1",
				resource: { kind: "device", platform: "android", id: "emulator-5554", name: "Pixel 10" },
				state: "stale",
				stopReason: "idle",
			},
		],
	};

	test("keeps device-like leases (local, remote, host) and drops ports and builds", () => {
		expect(deviceLeases(doc)).toEqual([
			{ id: "r1", kind: "remote-device", platform: "ios", name: "iPhone 17", state: "alive", label: "cloud-test" },
			{ id: "d1", kind: "device", platform: "android", name: "Pixel 10", state: "stale", stopReason: "idle" },
		]);
	});

	test("a malformed document is no leases", () => {
		expect(deviceLeases({})).toEqual([]);
		expect(deviceLeases({ leases: [{ id: "x" }] })).toEqual([]);
	});
});

describe("leaseLabel", () => {
	test("names where the device is, what it is and its state", () => {
		expect(
			leaseLabel({
				id: "r1",
				kind: "remote-device",
				platform: "ios",
				name: "iPhone 17",
				state: "alive",
				label: "cloud-test",
			})
		).toBe("r1 · cloud ios iPhone 17 · alive · cloud-test");
		expect(
			leaseLabel({
				id: "d1",
				kind: "device",
				platform: "android",
				name: "Pixel 10",
				state: "stale",
				stopReason: "idle",
			})
		).toBe("d1 · local android Pixel 10 · stop_reason: idle");
	});
});

describe("summarizeWhoami", () => {
	test("pulls account, org, Revyl state + approval and billing into lines", () => {
		const lines = summarizeWhoami({
			apiUrl: "https://api.staging.warden.co.nz",
			account: "staging",
			user: { email: "me@example.com" },
			organization: { name: "Acme", slug: "acme" },
			remote: {
				state: "awaiting_approval",
				active: 0,
				approval: { userCode: "ABCD-1234", uri: "https://revyl.example/approve", expiresAt: "x" },
			},
			billing: {
				balanceUsd: 2,
				ratePerMinuteUsd: 0.15,
				estMinutesLeft: 13,
				lowBalance: false,
				trial: { state: "held", amountUsd: 2 },
				billingUrl: "https://app.example/billing",
			},
		});
		expect(lines).toEqual([
			"api        https://api.staging.warden.co.nz",
			"account    staging (me@example.com)",
			"org        Acme (acme)",
			"revyl      awaiting_approval · 0 active",
			"approve    ABCD-1234 at https://revyl.example/approve",
			"balance    $2.00 · $0.15/min · ~13 min left",
			"trial      held ($2.00)",
		]);
	});

	test("missing pieces read as unknown, never throw", () => {
		expect(summarizeWhoami({})).toEqual([
			"api        ?",
			"account    ? (?)",
			"org        none",
			"revyl      not connected",
			"balance    billing unavailable",
		]);
	});
});
