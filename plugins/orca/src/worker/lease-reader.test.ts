import { describe, expect, test } from "bun:test";
import { type AsyncResult, ok } from "@delacour/warden-types/result";
import type { Warden } from "./find-warden";
import { createLeaseReader } from "./lease-reader";
import type { AgentLease } from "./leases";
import { lease } from "./testing";

const warden: Warden = { argv: ["/bin/warden"], version: "1.0.0" };

function setup(over: { find?: () => AsyncResult<Warden>; list?: () => AsyncResult<AgentLease[]> } = {}) {
	const calls = { find: 0, list: 0 };
	const clock = { now: 0 };
	const reader = createLeaseReader({
		now: () => clock.now,
		find: () => {
			calls.find += 1;
			return over.find?.() ?? Promise.resolve(ok(warden));
		},
		list: () => {
			calls.list += 1;
			return over.list?.() ?? Promise.resolve(ok([lease()]));
		},
	});
	return { reader, calls, clock };
}

describe("lease reader", () => {
	test("readers share one run of warden, and its answer for a moment", async () => {
		const { reader, calls, clock } = setup();
		await Promise.all([reader.read({ fresh: false }), reader.read({ fresh: false })]);
		await reader.read({ fresh: false });
		expect(calls).toEqual({ find: 1, list: 1 });
		clock.now = 1_000;
		await reader.read({ fresh: false });
		expect(calls).toEqual({ find: 1, list: 2 });
	});

	test("a fresh read always runs warden, and others then use its answer", async () => {
		const { reader, calls } = setup();
		await reader.read({ fresh: false });
		await reader.read({ fresh: true });
		await reader.read({ fresh: false });
		expect(calls.list).toBe(2);
	});

	test("warden is looked for again after a failure", async () => {
		const { reader, calls } = setup({ list: async () => ({ success: false, error: "boom" }) });
		expect(await reader.read({ fresh: true })).toEqual({
			success: false,
			error: { code: "warden-failed", message: "boom" },
		});
		await reader.read({ fresh: true });
		expect(calls.find).toBe(2);
	});

	test("a missing warden is not searched for on every poll, until the settings change or a while passes", async () => {
		const { reader, calls, clock } = setup({ find: async () => ({ success: false, error: "none" }) });
		expect(await reader.read({ fresh: true })).toEqual({ success: false, error: { code: "no-warden" } });
		await reader.read({ fresh: true });
		expect(calls).toEqual({ find: 1, list: 0 });
		reader.reset();
		await reader.read({ fresh: true });
		expect(calls.find).toBe(2);
		clock.now = 31_000;
		await reader.read({ fresh: true });
		expect(calls.find).toBe(3);
	});

	test("tells which warden it reads with, without another search", async () => {
		const { reader, calls } = setup();
		await reader.read({ fresh: true });
		expect(await reader.warden()).toMatchObject({ success: true });
		expect(calls.find).toBe(1);
	});
});
