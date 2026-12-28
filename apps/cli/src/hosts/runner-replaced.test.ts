import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { getHost, type HostRelay, putHost } from "@delacour/warden-core/hosts/registry";
import type { RelayHost } from "../remote/api.types";
import { type TestContext, testContext } from "../testing";
import { adoptReplacement, dropReplacedNote, replacementOf, showReplacedNote } from "./runner-replaced";

let c: TestContext;
beforeEach(() => {
	c = testContext([]);
});
afterEach(() => c.cleanup());

const API = "https://api.test";
const old = { apiUrl: API, hostId: "h1" };
const pin: HostRelay = { ...old, runner: "mini", relayUrl: "wss://relay.test", account: "work", organization: "org1" };
const again: RelayHost = {
	id: "h2",
	name: "mini",
	status: "online",
	relayUrl: "wss://relay2.test",
	network: "tailnet",
};
const put = (name: string, relay: HostRelay) =>
	putHost(c.db, { name, ssh: { hostname: "relay" }, relay, version: "1.0.0", addedAt: 7 });
const adopt = (listed: RelayHost[], organization: string | undefined = "org1") =>
	adoptReplacement(c.db, old, { organization, runners: listed });

describe("a runner enrolled again under its name", () => {
	test("its record moves to the new runner, keeping the account and organization that dial it", () => {
		put("mini", pin);
		expect(adopt([again])?.name).toBe("mini");
		expect(getHost(c.db, "mini")).toEqual({
			name: "mini",
			ssh: { hostname: "relay" },
			relay: {
				apiUrl: API,
				hostId: "h2",
				runner: "mini",
				relayUrl: "wss://relay2.test",
				network: "tailnet",
				account: "work",
				organization: "org1",
				replaced: "h1",
			},
			addedAt: 7,
		});
	});

	test("a command that still holds the old id finds the new runner", () => {
		put("mini", pin);
		expect(replacementOf(c.db, old)).toBeUndefined();
		adopt([again]);
		expect(replacementOf(c.db, old)?.hostId).toBe("h2");
		expect(replacementOf(c.db, { ...old, apiUrl: "https://other.test" })).toBeUndefined();
	});

	test("another local name for it is found by the runner's own name, never by the local one", () => {
		put("desk", { ...pin, runner: "mini" });
		expect(adopt([{ ...again, id: "h3", name: "desk" }])).toBeUndefined();
		expect(adopt([again])?.name).toBe("desk");
		expect(getHost(c.db, "desk")?.relay?.hostId).toBe("h2");
	});

	describe("saying so", () => {
		const line = (name: string) => `${name} was enrolled again: using the new runner`;

		test("the next command on the host says it once, for each local name that moved", () => {
			put("desk", { ...pin, runner: "mini" });
			put("mini", pin);
			adopt([again]);
			showReplacedNote(c, "mini");
			showReplacedNote(c, "mini");
			expect(c.stderr).toEqual([line("mini")]);
			showReplacedNote(c, "desk");
			expect(c.stderr).toEqual([line("mini"), line("desk")]);
		});

		test("a detached command has nobody to say it to: it is left for the next one", () => {
			put("mini", pin);
			adopt([again]);
			showReplacedNote({ ...c, env: { ...c.env, WARDEN_DETACHED: "1" } }, "mini");
			expect(c.stderr).toEqual([]);
			showReplacedNote(c, "mini");
			expect(c.stderr).toEqual([line("mini")]);
		});

		test("nothing to say when nothing moved, or once the host was removed", () => {
			put("mini", pin);
			adopt([{ ...again, name: "studio" }]);
			showReplacedNote(c, "mini");
			adopt([again]);
			dropReplacedNote(c.db, "mini");
			showReplacedNote(c, "mini");
			expect(c.stderr).toEqual([]);
		});
	});

	const kept: [string, RelayHost[], string | undefined][] = [
		["the old runner is still listed: the refusal is real", [again, { ...again, id: "h1", name: "was-mini" }], "org1"],
		["no runner has the name", [{ ...again, name: "studio" }], "org1"],
		["two runners have the name", [again, { ...again, id: "h3" }], "org1"],
		["the list is another organization's", [again], "org2"],
		["the organization is not known", [again], undefined],
		["the new runner has no relay address", [{ id: "h2", name: "mini", status: "online" }], "org1"],
	];
	test.each(kept)("nothing changes when %s", (_, listed, organization) => {
		put("mini", pin);
		const before = getHost(c.db, "mini");
		expect(adoptReplacement(c.db, old, { organization, runners: listed })).toBeUndefined();
		expect(getHost(c.db, "mini")).toEqual(before);
	});

	test("a record from before the runner's own name was kept is left alone, even when a runner has its local name", () => {
		const { runner: _, ...older } = pin;
		put("mini", older);
		expect(adopt([again])).toBeUndefined();
		expect(getHost(c.db, "mini")?.relay).toEqual(older);
	});

	test("a record that names no organization is left alone: the session's own one may have changed", () => {
		const { organization: _, ...unpinned } = pin;
		put("mini", unpinned);
		expect(adoptReplacement(c.db, old, { organization: undefined, runners: [again] })).toBeUndefined();
		expect(adopt([again])).toBeUndefined();
	});
});
