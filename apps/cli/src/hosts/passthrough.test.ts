import { afterEach, describe, expect, test } from "bun:test";
import { type HostRecord, putHost } from "@delacour/warden-core/hosts/registry";
import type { Owner } from "@delacour/warden-core/types";
import { type TestContext, testContext } from "../testing";
import { passthroughArgs, relayLineFilter, runPassthrough } from "./passthrough";

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const ctx of ctxs.splice(0)) ctx.cleanup();
});

const OWNER: Owner = { kind: "agent", sessionId: "s1", cwd: "/repo" };
const HOST: HostRecord = { name: "mac", ssh: { hostname: "mac.tail" }, wardenPath: "/w/warden", addedAt: 1 };

function context(leases: { host: string; remote: string }[] = []): { ctx: TestContext; ids: string[] } {
	const ctx = testContext([]);
	ctxs.push(ctx);
	putHost(ctx.db, HOST);
	const ids = leases.map(
		(l) =>
			ctx.db.insertLease(
				{
					resource: {
						kind: "host-device",
						host: l.host,
						remoteLeaseId: l.remote,
						platform: "ios",
						id: `U-${l.remote}`,
						name: "iPhone",
					},
					owner: OWNER,
					ttlMs: 60_000,
				},
				0
			).id
	);
	return { ctx, ids };
}

describe("passthroughArgs", () => {
	test("a local host lease id becomes the host's id", () => {
		const { ctx, ids } = context([{ host: "mac", remote: "R1" }]);
		expect(passthroughArgs(ctx, OWNER, "mac", ["perf", "metrics", "--lease", ids[0] ?? ""])).toEqual({
			success: true,
			data: ["perf", "metrics", "--lease", "R1"],
		});
		expect(passthroughArgs(ctx, OWNER, "mac", ["perf", "metrics", `--lease=${ids[0]}`])).toMatchObject({
			data: ["perf", "metrics", "--lease=R1"],
		});
	});

	test("a device-bound perf call with no --lease gets the caller's only lease on that host", () => {
		const { ctx } = context([{ host: "mac", remote: "R1" }]);
		expect(passthroughArgs(ctx, OWNER, "mac", ["perf", "start", "--json"])).toMatchObject({
			data: ["perf", "start", "--json", "--lease", "R1"],
		});
		expect(passthroughArgs(ctx, OWNER, "mac", ["perf", "report", "S1"])).toMatchObject({
			data: ["perf", "report", "S1"],
		});
		expect(passthroughArgs(ctx, OWNER, "mac", ["golden", "ls"])).toMatchObject({ data: ["golden", "ls"] });
	});

	test("none or several leases on the host, or a lease on another host: the error says what to do", () => {
		const none = context();
		const r0 = passthroughArgs(none.ctx, OWNER, "mac", ["perf", "start"]);
		expect(!r0.success && r0.error).toContain("warden claim <platform> --host mac");
		const two = context([
			{ host: "mac", remote: "R1" },
			{ host: "mac", remote: "R2" },
		]);
		const r2 = passthroughArgs(two.ctx, OWNER, "mac", ["perf", "start"]);
		expect(!r2.success && r2.error).toContain("pass --lease");
		const other = context([{ host: "studio", remote: "R1" }]);
		const r3 = passthroughArgs(other.ctx, OWNER, "mac", ["perf", "start", "--lease", other.ids[0] ?? ""]);
		expect(!r3.success && r3.error).toContain("on studio, not mac");
	});
});

describe("runPassthrough", () => {
	test("runs the host's warden over ssh with a TTY when interactive, and passes its exit code back", async () => {
		const { ctx } = context();
		const seen: string[][] = [];
		const code = await runPassthrough(ctx, "mac", ["golden", "ls"], {
			tty: true,
			spawn: async (argv) => {
				seen.push([...argv]);
				return { exitCode: 3, stderr: "" };
			},
		});
		expect(code).toBe(3);
		expect(seen[0]).toContain("-t");
		expect(seen[0]?.slice(seen[0].indexOf("--") + 1)).toEqual(["/w/warden", "golden", "ls"]);
	});

	test("ssh's own failure is HOST_UNREACHABLE / HOST_AUTH with its exit code; an unknown host is HOST_UNKNOWN", async () => {
		const { ctx } = context();
		const down = await runPassthrough(ctx, "mac", ["golden", "ls"], {
			spawn: async () => ({ exitCode: 255, stderr: "ssh: connect to host mac.tail: Connection refused\n" }),
		});
		expect(down).toBe(12);
		expect(ctx.stderr.join("\n")).toContain("ssh could not reach the host");
		expect(await runPassthrough(ctx, "nope", ["golden", "ls"], {})).toBe(15);
	});

	test("a relayed host: the dial's relay[<kind>] line is held back from the terminal (one formatted line only)", async () => {
		const { ctx } = context();
		putHost(ctx.db, {
			name: "mini",
			ssh: { hostname: "relay" },
			relay: { apiUrl: "https://api.warden.test", hostId: "h-mini", relayUrl: "wss://relay.warden.test" },
			addedAt: 2,
		});
		const held: (boolean | undefined)[] = [];
		const code = await runPassthrough(ctx, "mini", ["golden", "ls"], {
			spawn: async (_argv, opts) => {
				held.push(opts?.holdRelayLines);
				return { exitCode: 255, stderr: "relay[paused]: the runner is paused by an organization admin\n" };
			},
		});
		expect(code).toBe(12);
		expect(held).toEqual([true]);
		expect(ctx.stderr.join("\n")).toContain("mini: the runner is paused by an organization admin");
		expect(ctx.stderr.join("\n")).not.toContain("relay[");
		await runPassthrough(ctx, "mac", ["golden", "ls"], {
			spawn: async (_argv, opts) => {
				held.push(opts?.holdRelayLines);
				return { exitCode: 0, stderr: "" };
			},
		});
		expect(held).toEqual([true, false]);
	});
});

describe("relayLineFilter", () => {
	function run(chunks: string[]): string {
		let out = "";
		const filter = relayLineFilter((text) => {
			out += text;
		});
		for (const c of chunks) filter.push(c);
		filter.end();
		return out;
	}

	test("drops a relay[<kind>]: line, even split across chunks, and passes every other line", () => {
		expect(run(["building…\nrelay[paused]: the runner is paused\n"])).toBe("building…\n");
		expect(run(["rel", "ay[offl", "ine]: the runner is offline\nafter\n"])).toBe("after\n");
		expect(run(["relay[nope]: not a kind\n"])).toBe("relay[nope]: not a kind\n");
		expect(run(["relayed fine\n", "re"])).toBe("relayed fine\nre");
	});

	test("a line that cannot be a relay line is written as it comes, before its newline", () => {
		let out = "";
		const filter = relayLineFilter((text) => {
			out += text;
		});
		filter.push("progress 50%");
		expect(out).toBe("progress 50%");
		filter.push("\rprogress 100%\n");
		expect(out).toBe("progress 50%\rprogress 100%\n");
	});
});
