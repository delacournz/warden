import { afterEach, describe, expect, test } from "bun:test";
import type { ExecResult } from "@delacour/warden-core/exec";
import { putHost } from "@delacour/warden-core/hosts/registry";
import { Store } from "@delacour/warden-core/store";
import type { Lease, Owner, Resource } from "@delacour/warden-core/types";
import { fakeServer } from "../remote/api.testing";
import { OWNER_ENV } from "../simctl.testing";
import { type TestContext, testContext } from "../testing";
import { heartbeatCommand } from "./heartbeat";
import { lsCommand } from "./ls";
import { releaseCommand } from "./release";

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const c of ctxs.splice(0)) c.cleanup();
});

const me: Owner = { kind: "agent", sessionId: "me", cwd: "/" };

const ON_HOST: Resource = {
	kind: "host-device",
	host: "mac",
	remoteLeaseId: "R1",
	platform: "ios",
	id: "HOST-UDID",
	name: "warden-iphone-1",
};
const HOSTED: Resource = { kind: "remote-device", platform: "ios", id: "rd1", name: "iphone-17" };
const LOCAL: Resource = { kind: "device", platform: "ios", id: "U1", name: "warden-iphone-17-1" };

/** This machine after a restart, with a host and a hosted device that both answer, and what each was asked. */
function restarted() {
	const onHost: string[][] = [];
	const server = fakeServer();
	server.devices.set("rd1", {
		id: "rd1",
		platform: "ios",
		status: "ready",
		idleTimeoutS: 300,
		startedAt: "2026-10-30T00:00:00.000Z",
	});
	const ctx = testContext([], {
		fetch: server.fetch,
		exec: async (cmd: readonly string[]): Promise<ExecResult> => {
			if (cmd[0] !== "ssh") return { exitCode: 0, stdout: "", stderr: "" };
			const remote = cmd.slice(cmd.indexOf("--") + 2);
			onHost.push(remote);
			const answer = remote[0] === "heartbeat" ? { heartbeat: ["R1"], unknown: [] } : { released: ["R1"] };
			return { exitCode: 0, stdout: JSON.stringify(answer), stderr: "" };
		},
	});
	ctxs.push(ctx);
	ctx.env = { ...ctx.env, ...OWNER_ENV, WARDEN_API_URL: "https://api.test", WARDEN_TOKEN: server.token };
	putHost(ctx.db, { name: "mac", ssh: { hostname: "mac.tail" }, addedAt: 1 });
	const before = new Store(ctx.db.db, () => "bootsession:before");
	const take = (resource: Resource, at = ctx.now()): Lease =>
		before.insertLease({ resource, owner: me, ttlMs: 60_000 }, at);
	return { ctx, onHost, server, take };
}

describe("after a restart, a lease on a device elsewhere (another host's, or a hosted one)", () => {
	test("ls: still alive; the local device's is stale", async () => {
		const { ctx, take } = restarted();
		const [host, hosted, local] = [take(ON_HOST), take(HOSTED), take(LOCAL)];
		ctx.argv = ["--json"];
		expect(await lsCommand.run(ctx)).toBe(0);
		const rows: Array<{ id: string; state: string; endedByReboot?: true }> = JSON.parse(ctx.stdout.join("\n")).leases;
		const seen = new Map(rows.map((l) => [l.id, [l.state, l.endedByReboot]]));
		expect(seen.get(host.id)).toEqual(["alive", undefined]);
		expect(seen.get(hosted.id)).toEqual(["alive", undefined]);
		expect(seen.get(local.id)).toEqual(["stale", true]);
	});

	test("heartbeat renews it here and there; the local device's is unknown", async () => {
		const { ctx, onHost, server, take } = restarted();
		const at = ctx.now() - 30_000;
		const [host, hosted, local] = [take(ON_HOST, at), take(HOSTED, at), take(LOCAL, at)];
		ctx.argv = ["--mine", "--json"];
		expect(await heartbeatCommand.run(ctx)).toBe(1);
		const out = JSON.parse(ctx.stdout.join("\n"));
		expect([...out.heartbeat].sort()).toEqual([host.id, hosted.id].sort());
		expect(out.unknown).toEqual([local.id]);
		for (const l of [host, hosted]) expect(ctx.db.getLease(l.id)?.heartbeatAt).toBe(ctx.now());
		expect(onHost).toEqual([["heartbeat", "R1", "--json"]]);
		expect(server.calls.map((c) => `${c.method} ${c.path}`)).toContain("POST /v1/devices/rd1/heartbeat");
	});

	for (const argv of [["--mine"], ["--all"]]) {
		test(`release ${argv.join(" ")} reaches the host and stops the hosted device`, async () => {
			const { ctx, onHost, server, take } = restarted();
			take(ON_HOST);
			take(HOSTED);
			ctx.argv = [...argv, "--json"];
			expect(await releaseCommand.run(ctx)).toBe(0);
			expect(JSON.parse(ctx.stdout.join("\n"))).toMatchObject({ hostReleased: ["R1"], remoteStopped: ["rd1"] });
			expect(onHost).toEqual([["release", "R1", "--json", "--shutdown"]]);
			expect(server.devices.get("rd1")?.status).toBe("stopped");
			expect(ctx.db.listLeases()).toEqual([]);
		});
	}
});
