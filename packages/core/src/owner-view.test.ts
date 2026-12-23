import { describe, expect, test } from "bun:test";
import { HOST_OWNER_ENV, hostOwnerEnv } from "./hosts/registry";
import { describeOwnerFor, LOCAL_VIEW, ownerKeyFor, ownerLocationFor, ownerViewFor, ownerViewOf } from "./owner-view";
import { ownerKey, ownerTag } from "./store";
import type { HostOwner, Owner } from "./types";

const alice: HostOwner = { kind: "host", machineId: "m1", user: "alice", org: "o1" };
const bob: HostOwner = { kind: "host", machineId: "m1", user: "bob", org: "o1" };
const agent: Owner = { kind: "agent", sessionId: "sess-9", cwd: "/w/x", repo: "salient", worktree: "cowrie" };
const served = (owner: HostOwner) => ownerViewOf({ [HOST_OWNER_ENV]: hostOwnerEnv(owner) });

describe("ownerViewOf", () => {
	test("local without WARDEN_HOST_OWNER; remote with it; remote with no caller when it does not parse", () => {
		expect(ownerViewOf({})).toEqual(LOCAL_VIEW);
		expect(ownerViewOf({ [HOST_OWNER_ENV]: "" })).toEqual(LOCAL_VIEW);
		expect(served(alice)).toEqual({ kind: "remote", caller: alice });
		expect(ownerViewOf({ [HOST_OWNER_ENV]: '{"machineId":"m1","user":"has space"}' })).toEqual({ kind: "remote" });
	});
});

describe("ownerViewFor", () => {
	test("a host owner caller is remote; an agent, user or ci caller is local", () => {
		expect(ownerViewFor(alice)).toEqual({ kind: "remote", caller: alice });
		expect(ownerViewFor(agent)).toEqual(LOCAL_VIEW);
		expect(describeOwnerFor(bob, ownerViewFor(alice))).toBe(`other ${ownerTag(bob)}`);
	});
});

describe("describing an owner to a viewer", () => {
	test("locally (the host admin) every owner keeps its raw description and location", () => {
		expect(describeOwnerFor(bob, LOCAL_VIEW)).toBe("host bob@m1");
		expect(ownerLocationFor(agent, LOCAL_VIEW)).toBe("salient/cowrie");
		expect(ownerKeyFor(ownerKey(bob), LOCAL_VIEW)).toBe(ownerKey(bob));
	});
	test("a remote caller sees itself as itself", () => {
		expect(describeOwnerFor(alice, served(alice))).toBe("host alice@m1");
		expect(ownerKeyFor(ownerKey(alice), served(alice))).toBe(ownerKey(alice));
	});
	test("a remote caller sees every other owner as the ls --json hash, and no location", () => {
		const view = served(alice);
		expect(describeOwnerFor(bob, view)).toBe(`other ${ownerTag(bob)}`);
		expect(describeOwnerFor(agent, view)).toBe(`other ${ownerTag(agent)}`);
		const aliceSsh: HostOwner = { kind: "host", machineId: "m1", user: "alice" };
		expect(describeOwnerFor(aliceSsh, view)).toBe(`other ${ownerTag(aliceSsh)}`);
		expect(ownerLocationFor(agent, view)).toBeUndefined();
		expect(ownerKeyFor(ownerKey(bob), view)).toBe(`other ${ownerTag(bob)}`);
	});
	test("an unreadable caller sees nobody raw (fail closed)", () => {
		const view = ownerViewOf({ [HOST_OWNER_ENV]: "nope" });
		expect(describeOwnerFor(alice, view)).toBe(`other ${ownerTag(alice)}`);
		expect(ownerLocationFor(agent, view)).toBeUndefined();
	});
});

test("in packages/core only types.ts (the definitions) and owner-view.ts call describeOwner / ownerLocation bare", async () => {
	const src = new URL("./", import.meta.url).pathname;
	const found: string[] = [];
	for await (const rel of new Bun.Glob("**/*.ts").scan(src)) {
		if (/\.(test|testing)\.ts$/.test(rel)) continue;
		if (/\b(describeOwner|ownerLocation)\(/.test(await Bun.file(`${src}${rel}`).text())) found.push(rel);
	}
	expect(found.sort()).toEqual(["owner-view.ts", "types.ts"]);
});
