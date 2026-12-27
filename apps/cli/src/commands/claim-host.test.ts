import { afterEach, describe, expect, test } from "bun:test";
import type { ExecResult } from "@delacour/warden-core/exec";
import { putHost } from "@delacour/warden-core/hosts/registry";
import { type TestContext, testContext } from "../testing";
import { type ClaimDeps, claimCommand, createClaimCommand } from "./claim";
import { heartbeatCommand } from "./heartbeat";
import { lsCommand } from "./ls";
import { releaseCommand } from "./release";

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const ctx of ctxs.splice(0)) ctx.cleanup();
});

const CLAIMED = JSON.stringify({
	leases: [{ leaseId: "R1", platform: "ios", udid: "U1", name: "warden-iphone-1", action: "boot" }],
});

function context(argv: string[], remotes: string[][] = [], claim?: () => ExecResult): TestContext {
	const ctx = testContext(argv, {
		exec: async (cmd: readonly string[]): Promise<ExecResult> => {
			const remote = cmd.slice(cmd.indexOf("--") + 2);
			remotes.push(remote);
			if (remote[0] === "claim") return claim?.() ?? { exitCode: 0, stdout: CLAIMED, stderr: "" };
			if (remote[0] === "heartbeat") return { exitCode: 0, stdout: '{"heartbeat":["R1"],"unknown":[]}', stderr: "" };
			return {
				exitCode: 0,
				stdout: '{"released":["R1"],"shutdown":["HOST-UDID"],"notes":["kept U2: booted by someone else"]}',
				stderr: "",
			};
		},
	});
	ctx.env.WARDEN_SESSION_ID = "s1";
	putHost(ctx.db, { name: "mac", ssh: { hostname: "mac.tail" }, addedAt: 1 });
	ctxs.push(ctx);
	return ctx;
}

const again = (ctx: TestContext, argv: string[]): TestContext => {
	ctx.argv = argv;
	ctx.stdout.length = 0;
	return ctx;
};

describe("warden claim --host", () => {
	test("claims on the host and prints the local lease with the host and the device", async () => {
		const remotes: string[][] = [];
		const ctx = context(["ios", "--host", "mac", "--profile", "iphone-17", "--json"], remotes);
		expect(await claimCommand.run(ctx)).toBe(0);
		expect(remotes[0]?.slice(0, 3)).toEqual(["claim", "ios", "--json"]);
		expect(remotes[0]).toContain("iphone-17");
		const out = JSON.parse(ctx.stdout.join(""));
		expect(out.leases[0]).toMatchObject({ host: "mac", remoteLeaseId: "R1", udid: "U1", platform: "ios" });
		expect(out.udids).toEqual(["U1"]);
		expect(ctx.db.listLeases()[0]?.resource.kind).toBe("host-device");
	});

	test("--host with --remote or --physical is a usage error", async () => {
		for (const extra of [["--remote"], ["--physical"]]) {
			const ctx = context(["ios", "--host", "mac", ...extra]);
			expect(await claimCommand.run(ctx)).toBe(1);
			expect(ctx.stderr.join("\n")).toContain("--host");
		}
	});

	test("an unknown host exits 15 (HOST_UNKNOWN)", async () => {
		const ctx = context(["ios", "--host", "nope"]);
		expect(await claimCommand.run(ctx)).toBe(15);
	});

	test("heartbeat and release are forwarded to the host; ls shows the host", async () => {
		const remotes: string[][] = [];
		const ctx = context(["ios", "--host", "mac", "--json"], remotes);
		await claimCommand.run(ctx);
		const id = ctx.db.listLeases()[0]?.id ?? "";
		expect(await heartbeatCommand.run(again(ctx, [id, "--json"]))).toBe(0);
		expect(remotes.at(-1)).toEqual(["heartbeat", "R1", "--json"]);
		expect(await lsCommand.run(again(ctx, ["--json"]))).toBe(0);
		expect(JSON.parse(ctx.stdout.join("")).leases[0].resource.host).toBe("mac");
		expect(await lsCommand.run(again(ctx, ["--hosts", "--json"]))).toBe(0);
		expect(JSON.parse(ctx.stdout.join("")).leases).toHaveLength(1);
		expect(await releaseCommand.run(again(ctx, [id, "--shutdown", "--json"]))).toBe(0);
		expect(remotes.at(-1)).toEqual(["release", "R1", "--json", "--shutdown"]);
		const doc = JSON.parse(ctx.stdout.join(""));
		expect(doc.hostReleased).toEqual(["R1"]);
		expect(doc.shutdown).toEqual(["HOST-UDID"]);
		expect(doc.notes).toContain("on the host: kept U2: booted by someone else");
		expect(ctx.db.listLeases()).toHaveLength(0);
	});
});

describe("warden release of a host lease", () => {
	const releasedWith = async (...flags: string[]): Promise<string[] | undefined> => {
		const remotes: string[][] = [];
		const ctx = context(["ios", "--host", "mac", "--json"], remotes);
		await claimCommand.run(ctx);
		const id = ctx.db.listLeases()[0]?.id ?? "";
		expect(await releaseCommand.run(again(ctx, [id, ...flags, "--json"]))).toBe(0);
		expect(ctx.db.listLeases()).toHaveLength(0);
		return remotes.at(-1);
	};

	test("shuts the device down on the host by default", async () => {
		expect(await releasedWith()).toEqual(["release", "R1", "--json", "--shutdown"]);
	});

	test("--no-shutdown leaves it running, and is not itself sent (the host's allowlist refuses it)", async () => {
		expect(await releasedWith("--no-shutdown")).toEqual(["release", "R1", "--json"]);
	});
});

/** A claim command whose signals and device wait the test holds. */
function interruptible(wait: (signal: () => void) => void | Promise<void> = () => {}) {
	const handlers = new Map<string, () => void>();
	const waited: string[][] = [];
	const exits: number[] = [];
	const signal = () => handlers.get("SIGINT")?.();
	const deps: ClaimDeps = {
		onSignal: (name, handler) => {
			handlers.set(name, handler);
			return () => void handlers.delete(name);
		},
		exit: (code) => void exits.push(code),
		hostReady: async (_ctx, leases) => {
			waited.push(leases.map((l) => l.resource.id));
			await wait(signal);
			return new Map();
		},
	};
	return { command: createClaimCommand(deps), handlers, waited, signal, exits };
}

describe("warden claim --host, waiting for the device", () => {
	test("the claim returns after the device was waited for, and listens for no signal afterwards", async () => {
		const ctx = context(["ios", "--host", "mac", "--json"]);
		ctx.env.WARDEN_HOST_WARM = undefined;
		const { command, handlers, waited } = interruptible();
		expect(await command.run(ctx)).toBe(0);
		expect(waited).toEqual([["U1"]]);
		expect(JSON.parse(ctx.stdout.join("")).udids).toEqual(["U1"]);
		expect([...handlers.keys()]).toEqual([]);
	});

	test("a second Ctrl-C ends the command at once; the first keeps the listener ora's cleanup looks for", async () => {
		const ctx = context(["ios", "--host", "mac", "--json"]);
		ctx.env.WARDEN_HOST_WARM = undefined;
		const seen: Array<{ exits: number[]; listening: string[] }> = [];
		const { command, handlers, exits } = interruptible(async (signal) => {
			for (let press = 0; press < 2; press++) {
				signal();
				await Bun.sleep(0);
				seen.push({ exits: [...exits], listening: [...handlers.keys()] });
			}
		});
		await command.run(ctx);
		const listening = ["SIGINT", "SIGTERM"];
		expect(seen).toEqual([
			{ exits: [], listening },
			{ exits: [130], listening },
		]);
	});

	test("a second Ctrl-C during the wait drops the lease recorded here before it exits", async () => {
		const ctx = context(["ios", "--host", "mac", "--json"]);
		ctx.env.WARDEN_HOST_WARM = undefined;
		const heldAfterPress: number[] = [];
		const { command, exits } = interruptible(async (signal) => {
			for (let press = 0; press < 2; press++) {
				signal();
				await Bun.sleep(0);
				heldAfterPress.push(ctx.db.listLeases().length);
			}
		});
		await command.run(ctx);
		expect(exits).toEqual([130]);
		expect(heldAfterPress).toEqual([1, 0]);
	});

	test("a second Ctrl-C during a repeat claim's wait keeps the lease the first claim returned", async () => {
		const argv = ["ios", "--host", "mac", "--idempotency-key", "k1", "--json"];
		const ctx = context(argv);
		ctx.env.WARDEN_HOST_WARM = undefined;
		expect(await interruptible().command.run(ctx)).toBe(0);
		const { command, exits } = interruptible((signal) => {
			signal();
			signal();
		});
		await command.run(again(ctx, argv));
		expect(exits).toEqual([130]);
		expect(ctx.db.listLeases()).toHaveLength(1);
	});

	test("Ctrl-C drops the local lease before it asks the host, which may never answer, and says so", async () => {
		const leasesHere: number[] = [];
		const ctx = context(["ios", "--host", "mac", "--json"]);
		const { exec } = ctx;
		ctx.exec = async (cmd, opts) => {
			if (cmd.includes("release")) leasesHere.push(ctx.db.listLeases().length);
			return exec(cmd, opts);
		};
		ctx.env.WARDEN_HOST_WARM = undefined;
		const { command } = interruptible((signal) => signal());
		expect(await command.run(ctx)).toBe(130);
		expect(leasesHere).toEqual([0]);
		expect(ctx.stderr.join("\n")).toContain("releasing on mac; Ctrl-C again to stop waiting");
	});

	test("Ctrl-C with the host gone does not say the device was released there", async () => {
		const ctx = context(["ios", "--host", "mac", "--json"]);
		const { exec } = ctx;
		ctx.exec = async (cmd, opts) =>
			cmd.includes("release") ? { exitCode: 255, stdout: "", stderr: "Connection refused" } : exec(cmd, opts);
		ctx.env.WARDEN_HOST_WARM = undefined;
		const { command } = interruptible((signal) => signal());
		expect(await command.run(ctx)).toBe(130);
		expect(ctx.stderr.join("\n")).toContain("the host lease expires there on its own");
		expect(ctx.stderr.join("\n")).not.toContain("released on mac");
	});

	test("Ctrl-C while the device is waited for releases it there and here and exits 130", async () => {
		const remotes: string[][] = [];
		const ctx = context(["ios", "--host", "mac", "--json"], remotes);
		ctx.env.WARDEN_HOST_WARM = undefined;
		const { command, handlers } = interruptible((signal) => signal());
		expect(await command.run(ctx)).toBe(130);
		expect(remotes.at(-1)).toEqual(["release", "R1", "--json"]);
		expect(ctx.db.listLeases()).toEqual([]);
		expect(ctx.stdout.join("")).not.toContain("udids");
		expect(ctx.stderr.join("\n")).toContain("interrupted");
		expect([...handlers.keys()]).toEqual([]);
	});

	test("Ctrl-C while the host claims sends no second claim, leaves no lease and exits 130", async () => {
		const remotes: string[][] = [];
		const held = interruptible();
		// the terminal's Ctrl-C ends the ssh child too
		const ctx = context(["ios", "--host", "mac"], remotes, () => {
			held.signal();
			return { exitCode: 255, stdout: "", stderr: "" };
		});
		expect(await held.command.run(ctx)).toBe(130);
		expect(remotes.filter((r) => r[0] === "claim")).toHaveLength(1);
		expect(held.waited).toEqual([]);
		expect(ctx.db.listLeases()).toEqual([]);
	});

	test("Ctrl-C during a repeat claim's wait keeps the lease the first claim returned", async () => {
		const remotes: string[][] = [];
		const ctx = context(["ios", "--host", "mac", "--idempotency-key", "k1", "--json"], remotes);
		ctx.env.WARDEN_HOST_WARM = undefined;
		expect(await interruptible().command.run(ctx)).toBe(0);
		const [held] = ctx.db.listLeases();
		expect(held?.resource.kind).toBe("host-device");
		const { command } = interruptible((signal) => signal());
		expect(await command.run(again(ctx, ["ios", "--host", "mac", "--idempotency-key", "k1", "--json"]))).toBe(130);
		expect(remotes.filter((r) => r[0] === "release")).toEqual([]);
		expect(ctx.db.listLeases().map((l) => l.id)).toEqual([held?.id ?? ""]);
	});
});
