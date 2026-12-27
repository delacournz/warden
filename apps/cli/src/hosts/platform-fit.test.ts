import { afterEach, describe, expect, test } from "bun:test";
import type { Platform } from "@delacour/warden-core/types";
import { claimCommand } from "../commands/claim";
import { type FakeServer, fakeServer } from "../remote/api.testing";
import type { RelayHost } from "../remote/api.types";
import { type TestContext, testContext } from "../testing";
import { pickAutoRunner } from "./cloud";

/** An iOS claim never lands on a Linux runner, and an Android claim never on a cloud Mac. */

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const ctx of ctxs.splice(0)) ctx.cleanup();
});

const runner = (name: string, os: "darwin" | "linux", cloud: boolean): RelayHost => ({
	id: `id-${name}`,
	name,
	status: "online",
	version: "1.0.0",
	relayUrl: "wss://relay.warden.test",
	os,
	arch: "arm64",
	...(cloud ? { provider: "namespace", managed: { state: "online" } } : {}),
});

const cloudMac = runner("cloud-mac", "darwin", true);
const cloudLinux = runner("cloud-linux", "linux", true);
const ownMac = runner("own-mac", "darwin", false);
const ownLinux = runner("own-linux", "linux", false);

describe("--host auto", () => {
	const usable = (hosts: RelayHost[], platform: Platform) => {
		const picked = pickAutoRunner(hosts, platform);
		return picked.kind === "picked" ? picked.ranked.map((h) => h.name) : [];
	};
	const all = [cloudMac, cloudLinux, ownMac, ownLinux];

	test("iOS only ever on a Mac", () => {
		expect(usable(all, "ios")).toEqual(["own-mac", "cloud-mac"]);
		expect(usable([cloudLinux, ownLinux], "ios")).toEqual([]);
	});

	test("Android never on a cloud Mac; a Mac of your own still serves it", () => {
		expect(usable(all, "android")).toEqual(["own-linux", "own-mac", "cloud-linux"]);
		expect(usable([cloudMac], "android")).toEqual([]);
	});
});

type World = { ctx: TestContext; server: FakeServer; argvs: string[][] };

function claim(argv: string[]): World {
	const server = fakeServer();
	const argvs: string[][] = [];
	const ctx = testContext(argv, {
		fetch: server.fetch,
		sleep: async () => undefined,
		exec: async (cmd) => {
			argvs.push([...cmd]);
			return { exitCode: 0, stdout: "{}", stderr: "" };
		},
	});
	ctx.env = {
		...ctx.env,
		WARDEN_SESSION_ID: "s1",
		WARDEN_API_URL: "https://api.warden.test",
		WARDEN_TOKEN: server.token,
	};
	ctxs.push(ctx);
	return { ctx, server, argvs };
}

describe.each<[Platform, RelayHost, string]>([
	["ios", cloudLinux, "iOS simulators need a Mac"],
	["android", cloudMac, "needs Linux"],
])("claim %s", (platform, wrong, why) => {
	test("--host cloud refuses a runner of the wrong OS, and claims nothing there", async () => {
		const { ctx, server, argvs } = claim([platform, "--host", "cloud"]);
		server.acquire = { status: 200, body: { host: wrong, instance: { state: "online" } } };
		server.hosts = [wrong];
		expect(await claimCommand.run(ctx)).toBe(1);
		expect(ctx.stderr.join("\n")).toContain(why);
		expect(argvs).toEqual([]);
		expect(ctx.db.listLeases()).toEqual([]);
	});

	test("--host auto finds no runner in it", async () => {
		const { ctx, server, argvs } = claim([platform, "--host", "auto"]);
		server.hosts = [wrong];
		expect(await claimCommand.run(ctx)).not.toBe(0);
		expect(ctx.stderr.join("\n")).toContain(why);
		expect(argvs).toEqual([]);
		expect(ctx.db.listLeases()).toEqual([]);
	});
});
