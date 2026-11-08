import { describe, expect, test } from "bun:test";
import { err, ok } from "@delacour/warden-types/result";
import { type SetupRun, setupDevices } from "./setup";

const devices = [
	{ worker: 0, udid: "U0" },
	{ worker: 1, udid: "U1" },
];

function run(extra: Partial<SetupRun> & Pick<SetupRun, "spec">): SetupRun {
	return {
		devices,
		env: {},
		cwd: "/tmp",
		logDir: "/tmp",
		spawn: () => ({ exited: Promise.resolve(0) }),
		...extra,
	};
}

describe("setupDevices trust", () => {
	test("installs the CA once on each device when asked", async () => {
		const seen: string[] = [];
		const out = await setupDevices(
			run({
				spec: { trustCa: true },
				installCa: async (d) => {
					seen.push(d.udid);
					return ok(undefined);
				},
			})
		);
		expect(seen.sort()).toEqual(["U0", "U1"]);
		expect(out.map((d) => [d.udid, d.ok, d.trust])).toEqual([
			["U0", true, { installed: true }],
			["U1", true, { installed: true }],
		]);
	});

	test("never installs without trustCa", async () => {
		let called = 0;
		const out = await setupDevices(
			run({
				spec: { command: "true" },
				installCa: async () => {
					called++;
					return ok(undefined);
				},
			})
		);
		expect(called).toBe(0);
		expect(out.every((d) => d.trust === undefined)).toBe(true);
	});

	test("a failed install is reported but does not drop the device", async () => {
		const out = await setupDevices(run({ spec: { trustCa: true }, installCa: async () => err("adb root failed") }));
		expect(out.every((d) => d.ok)).toBe(true);
		expect(out[0]?.trust).toEqual({ error: "adb root failed" });
	});

	test("a throwing install is caught", async () => {
		const out = await setupDevices(
			run({
				spec: { trustCa: true },
				installCa: async () => {
					throw new Error("kaput");
				},
			})
		);
		expect(out[0]?.trust).toEqual({ error: "kaput" });
	});

	test("runs before the setup command", async () => {
		const order: string[] = [];
		await setupDevices(
			run({
				devices: [devices[0] as (typeof devices)[number]],
				spec: { trustCa: true, command: "echo" },
				installCa: async () => {
					order.push("trust");
					return ok(undefined);
				},
				spawn: () => {
					order.push("command");
					return { exited: Promise.resolve(0) };
				},
			})
		);
		expect(order).toEqual(["trust", "command"]);
	});
});
