import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostRecord } from "@delacour/warden-core/hosts/registry";
import { fakeExec, type TestContext, testContext } from "../testing";
import { fetchReleaseBinary, isForcedCommandRefusal, setupHost, setupShellIdentity } from "./setup";

let ctx: TestContext | undefined;
const dirs: string[] = [];
afterEach(() => {
	ctx?.cleanup();
	ctx = undefined;
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const BASE = "https://github.com/delacournz/warden/releases/download/v0.21.0";
const BINARY = new TextEncoder().encode("pretend darwin warden");
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const scratch = () => {
	const dir = mkdtempSync(join(tmpdir(), "warden-setup-"));
	dirs.push(dir);
	return dir;
};
const serve = (files: Record<string, Uint8Array | string>, asked: string[]) => async (url: string) => {
	asked.push(url);
	const body = files[url];
	return body === undefined ? new Response("nope", { status: 404 }) : new Response(body);
};
const NO_GH = fakeExec([
	["gh ", { exitCode: 4, stderr: "To get started with GitHub CLI, please run:  gh auth login" }],
]);

describe("fetchReleaseBinary", () => {
	test("gh downloads it: checked against checksums.txt, no HTTPS", async () => {
		const dir = scratch();
		ctx = testContext([], {
			exec: async (cmd) => {
				writeFileSync(join(dir, "warden-darwin-arm64"), BINARY);
				writeFileSync(join(dir, "checksums.txt"), `${sha(BINARY)}  warden-darwin-arm64\n`);
				return { exitCode: cmd[0] === "gh" ? 0 : 127, stdout: "", stderr: "" };
			},
		});
		const asked: string[] = [];
		const got = await fetchReleaseBinary(ctx, {
			target: "darwin-arm64",
			version: "0.21.0",
			dir,
			fetch: serve({}, asked),
		});
		expect(got).toEqual({ success: true, data: join(dir, "warden-darwin-arm64") });
		expect(asked).toEqual([]);
	});

	test("gh missing or logged out: the public release over HTTPS, checksum-verified", async () => {
		ctx = testContext([], { exec: NO_GH });
		const dir = scratch();
		const asked: string[] = [];
		const got = await fetchReleaseBinary(ctx, {
			target: "darwin-arm64",
			version: "0.21.0",
			dir,
			fetch: serve(
				{
					[`${BASE}/checksums.txt`]: `${sha(BINARY)}  warden-darwin-arm64\n`,
					[`${BASE}/warden-darwin-arm64`]: BINARY,
				},
				asked
			),
		});
		expect(got).toEqual({ success: true, data: join(dir, "warden-darwin-arm64") });
		expect(readFileSync(join(dir, "warden-darwin-arm64"))).toEqual(Buffer.from(BINARY));
		expect(asked).toEqual([`${BASE}/checksums.txt`, `${BASE}/warden-darwin-arm64`]);
	});

	test("a checksum mismatch over HTTPS is refused and nothing is written", async () => {
		ctx = testContext([], { exec: NO_GH });
		const dir = scratch();
		const got = await fetchReleaseBinary(ctx, {
			target: "darwin-arm64",
			version: "0.21.0",
			dir,
			fetch: serve(
				{
					[`${BASE}/checksums.txt`]: `${"0".repeat(64)}  warden-darwin-arm64\n`,
					[`${BASE}/warden-darwin-arm64`]: BINARY,
				},
				[]
			),
		});
		expect(!got.success && got.error).toContain("checksum does not match checksums.txt");
		expect(() => readFileSync(join(dir, "warden-darwin-arm64"))).toThrow();
	});

	test("both fail: the error says what it tried and how to get past it", async () => {
		ctx = testContext([], { exec: NO_GH });
		const got = await fetchReleaseBinary(ctx, {
			target: "darwin-arm64",
			version: "0.21.0",
			dir: scratch(),
			fetch: async () => {
				throw new Error("getaddrinfo ENOTFOUND github.com");
			},
		});
		expect(!got.success && got.error).toContain("could not download warden-darwin-arm64 v0.21.0: gh (");
		expect(!got.success && got.error).toContain("gh auth login");
		expect(!got.success && got.error).toContain(
			`HTTPS (GET ${BASE}/checksums.txt failed: getaddrinfo ENOTFOUND github.com)`
		);
		expect(!got.success && got.error).toContain("Pass --binary <path to a warden for darwin-arm64>");
	});
});

describe("host setup re-run (an upgrade of a set-up host)", () => {
	const WARDEN_KEY = (home: string) => join(home, "hosts", "id_ed25519");
	const withLaptopKey = (home: string) => {
		mkdirSync(join(home, "hosts"), { recursive: true });
		writeFileSync(WARDEN_KEY(home), "private");
		writeFileSync(`${WARDEN_KEY(home)}.pub`, "ssh-ed25519 AAAA warden:abc:me");
	};
	const record = (home: string, extra: Partial<HostRecord> = {}): HostRecord => ({
		name: "mac",
		ssh: { user: "chris", hostname: "mac.tail" },
		identity: WARDEN_KEY(home),
		hostKey: "ssh-ed25519 HOSTKEY",
		wardenPath: "/Users/chris/.local/bin/warden",
		addedAt: 1,
		...extra,
	});
	const identityOf = (argv: readonly string[]) => {
		const at = argv.indexOf("-i");
		return at === -1 ? undefined : argv[at + 1];
	};

	test("setupShellIdentity: the flag, else the kept setup key, else identity unless it is the warden key", () => {
		const host = (extra: Partial<HostRecord>): HostRecord => ({
			name: "mac",
			ssh: { hostname: "m" },
			addedAt: 1,
			...extra,
		});
		expect(setupShellIdentity(host({ identity: "/k/user" }), undefined, "/w/key")).toBe("/k/user");
		expect(setupShellIdentity(host({ identity: "/w/key", setupIdentity: "/k/user" }), undefined, "/w/key")).toBe(
			"/k/user"
		);
		expect(setupShellIdentity(host({ identity: "/w/key", setupIdentity: "/k/user" }), "/k/flag", "/w/key")).toBe(
			"/k/flag"
		);
		expect(setupShellIdentity(host({ identity: "/w/key" }), undefined, "/w/key")).toBeUndefined();
		expect(setupShellIdentity(host({}), undefined, "/w/key")).toBeUndefined();
	});

	test("the shell uses the key kept from the first setup, never the warden key", async () => {
		const calls: string[][] = [];
		ctx = testContext([], { exec: fakeExec([["ssh ", { stdout: "Plan9 386\n" }]], calls) });
		const home = ctx.env.WARDEN_HOME ?? "";
		withLaptopKey(home);
		const got = await setupHost(ctx, record(home, { setupIdentity: "/Users/chris/.ssh/id_ed25519" }), {});
		expect(got.success).toBe(false); // stops at the unknown target, after the uname we look at
		expect(identityOf(calls[0] ?? [])).toBe("/Users/chris/.ssh/id_ed25519");
	});

	test("a record from before setupIdentity was kept: ssh's own keys, not the warden key", async () => {
		const calls: string[][] = [];
		ctx = testContext([], { exec: fakeExec([["ssh ", { stdout: "Plan9 386\n" }]], calls) });
		const home = ctx.env.WARDEN_HOME ?? "";
		withLaptopKey(home);
		await setupHost(ctx, record(home), {});
		expect(identityOf(calls[0] ?? [])).toBeUndefined();
	});

	test("a setup shell that lands in the forced command says to pass --setup-identity", async () => {
		ctx = testContext([], {
			exec: fakeExec([
				[
					"ssh ",
					{
						exitCode: 3,
						stderr: "warden __host-serve: refused: `uname` is not allowed over warden host (allowed: version, claim)\n",
					},
				],
			]),
		});
		const home = ctx.env.WARDEN_HOME ?? "";
		withLaptopKey(home);
		const got = await setupHost(ctx, record(home), {});
		expect(!got.success && got.error).toContain("mac: the setup shell reached warden's forced command");
		expect(!got.success && got.error).toContain("pass --setup-identity <key that logs in to mac>");
		expect(isForcedCommandRefusal("warden __host-serve: refused: `uname` is not allowed")).toBe(true);
		expect(isForcedCommandRefusal("uname: command not found")).toBe(false);
	});
});

describe("host setup: a kept setup key that stopped working", () => {
	test("the ssh failure names the kept key and --setup-identity", async () => {
		ctx = testContext([], {
			exec: fakeExec([["ssh ", { exitCode: 255, stderr: "chris@mac.tail: Permission denied (publickey).\n" }]]),
		});
		const home = ctx.env.WARDEN_HOME ?? "";
		mkdirSync(join(home, "hosts"), { recursive: true });
		writeFileSync(join(home, "hosts", "id_ed25519"), "private");
		writeFileSync(join(home, "hosts", "id_ed25519.pub"), "ssh-ed25519 AAAA warden:abc:me");
		const host: HostRecord = {
			name: "mac",
			ssh: { user: "chris", hostname: "mac.tail" },
			identity: join(home, "hosts", "id_ed25519"),
			setupIdentity: "/old/key",
			hostKey: "ssh-ed25519 HOSTKEY",
			addedAt: 1,
		};
		const got = await setupHost(ctx, host, {});
		expect(!got.success && got.error).toContain("Permission denied");
		expect(!got.success && got.error).toContain(
			"the setup key /old/key was kept from the last `warden host setup mac`: if it changed, pass --setup-identity"
		);
		// a flag the user passed is their own choice: no note about a kept key
		const flagged = await setupHost(ctx, host, { setupIdentity: "/new/key" });
		expect(!flagged.success && flagged.error).not.toContain("was kept from the last");
	});
});
