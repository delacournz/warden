import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HOST_OWNER_ENV, hostOwnerEnv } from "./hosts/registry";
import {
	describeOwnerFor,
	LOCAL_VIEW,
	ownerKeyFor,
	ownerLocationFor,
	ownerViewFor,
	ownerViewOf,
	viewLease,
} from "./owner-view";
import { openStore, ownerKey, ownerTag, type Store } from "./store";
import type { HostOwner, Lease, Owner } from "./types";

const alice: HostOwner = { kind: "host", machineId: "m1", user: "alice", org: "o1" };
const bob: HostOwner = { kind: "host", machineId: "m1", user: "bob", org: "o1" };
const agent: Owner = { kind: "agent", sessionId: "sess-9", cwd: "/w/x", repo: "salient", worktree: "cowrie" };
/** a store's part in a view: the secret its tags are keyed with */
const salts = { ownerTagSalt: () => "salt-of-this-home" };
const tag = (owner: Owner) => ownerTag(owner, salts.ownerTagSalt());
const served = (owner: HostOwner) => ownerViewOf({ [HOST_OWNER_ENV]: hostOwnerEnv(owner) }, salts);

describe("ownerViewOf", () => {
	test("local without WARDEN_HOST_OWNER; remote with it; remote with no caller when it does not parse", () => {
		expect(ownerViewOf({}, salts)).toEqual(LOCAL_VIEW);
		expect(ownerViewOf({ [HOST_OWNER_ENV]: "" }, salts)).toEqual(LOCAL_VIEW);
		expect(served(alice)).toEqual({ kind: "remote", caller: alice, salts });
		expect(ownerViewOf({ [HOST_OWNER_ENV]: '{"machineId":"m1","user":"has space"}' }, salts)).toEqual({
			kind: "remote",
			salts,
		});
	});
});

describe("ownerViewFor", () => {
	test("a host owner caller is remote; an agent, user or ci caller is local", () => {
		expect(ownerViewFor(alice, salts)).toEqual({ kind: "remote", caller: alice, salts });
		expect(ownerViewFor(agent, salts)).toEqual(LOCAL_VIEW);
		expect(describeOwnerFor(bob, ownerViewFor(alice, salts))).toBe(`other ${tag(bob)}`);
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
		expect(describeOwnerFor(bob, view)).toBe(`other ${tag(bob)}`);
		expect(describeOwnerFor(agent, view)).toBe(`other ${tag(agent)}`);
		const aliceSsh: HostOwner = { kind: "host", machineId: "m1", user: "alice" };
		expect(describeOwnerFor(aliceSsh, view)).toBe(`other ${tag(aliceSsh)}`);
		expect(ownerLocationFor(agent, view)).toBeUndefined();
		expect(ownerKeyFor(ownerKey(bob), view)).toBe(`other ${tag(bob)}`);
	});
	test("an unreadable caller sees nobody raw (fail closed)", () => {
		const view = ownerViewOf({ [HOST_OWNER_ENV]: "nope" }, salts);
		expect(describeOwnerFor(alice, view)).toBe(`other ${tag(alice)}`);
		expect(ownerLocationFor(agent, view)).toBeUndefined();
	});
});

describe("the hash is keyed with a secret of the machine's own store", () => {
	const homes: { dir: string; store: Store }[] = [];
	afterEach(() => {
		for (const { dir, store } of homes.splice(0)) {
			store.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});
	const home = (): Store => {
		const dir = mkdtempSync(join(tmpdir(), "warden-owner-view-"));
		const store = openStore(join(dir, "warden.db"));
		homes.push({ dir, store });
		return store;
	};
	const local: Owner = { kind: "user", pid: 123, cwd: "/" };

	test("the tag of user:123 differs between two homes, so hashing every pid finds nothing", () => {
		const [one, two] = [home(), home()];
		const tagIn = (store: Store) => describeOwnerFor(local, ownerViewFor(alice, store));
		expect(tagIn(one)).toMatch(/^other [0-9a-f]{12}$/);
		expect(tagIn(one)).not.toBe(tagIn(two));
		expect(tagIn(one)).not.toBe(`other ${ownerTag(local, "")}`);
	});

	test("one home gives one tag, across reads and across processes (a second handle on the same store)", () => {
		const one = home();
		const first = describeOwnerFor(local, ownerViewFor(alice, one));
		expect(describeOwnerFor(local, ownerViewFor(alice, one))).toBe(first);
		const again = openStore(join(homes[0]?.dir ?? "", "warden.db"));
		try {
			expect(ownerKeyFor(ownerKey(local), ownerViewFor(alice, again))).toBe(first);
		} finally {
			again.close();
		}
	});

	test("a local view never reads the secret", () => {
		const never = {
			ownerTagSalt: (): string => {
				throw new Error("read");
			},
		};
		expect(describeOwnerFor(bob, ownerViewOf({}, never))).toBe("host bob@m1");
		expect(describeOwnerFor(alice, ownerViewFor(alice, never))).toBe("host alice@m1");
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

test("viewLease keeps the store's own note about a pid's boot out of what `ls --json` shows", () => {
	const lease: Lease = {
		id: "l1",
		resource: { kind: "port", port: 1 },
		owner: agent,
		acquiredAt: 0,
		heartbeatAt: 0,
		ttlMs: 1,
		pid: 42,
		pidFromEarlierBoot: true,
	};
	for (const view of [LOCAL_VIEW, ownerViewFor(alice, salts)]) {
		expect(viewLease(lease, view)).not.toHaveProperty("pidFromEarlierBoot");
	}
});
