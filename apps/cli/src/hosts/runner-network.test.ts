import { afterEach, expect, test } from "bun:test";
import { getHost, putHost } from "@delacour/warden-core/hosts/registry";
import { type TestContext, testContext } from "../testing";
import { knownNetwork, learnNetwork } from "./runner-network";

let ctx: TestContext | undefined;
afterEach(() => ctx?.cleanup());

const runner = { apiUrl: "https://api.test", hostId: "h1" };

test("what a dial learned is kept on every local name of that runner, and on no other host", () => {
	const c = testContext([]);
	ctx = c;
	const relayed = (name: string, relay: { apiUrl: string; hostId: string; account?: string }) =>
		putHost(c.db, { name, ssh: { hostname: "relay" }, relay, version: "1.0.0", addedAt: 1 });
	relayed("mini", { ...runner, account: "work" });
	relayed("mini-too", runner);
	relayed("staging", { ...runner, apiUrl: "https://staging.test" });
	relayed("other", { ...runner, hostId: "h2" });
	putHost(c.db, { name: "lab", ssh: { hostname: "lab" }, addedAt: 1 });

	expect(knownNetwork(c.db, runner)).toBe("any");
	expect(knownNetwork(c.db, { ...runner, hostId: "h9" })).toBeUndefined();

	learnNetwork(c.db, runner, "tailnet");
	expect(knownNetwork(c.db, runner)).toBe("tailnet");
	const network = (name: string) => getHost(c.db, name)?.relay?.network;
	expect(["mini", "mini-too", "staging", "other", "lab"].map(network)).toEqual([
		"tailnet",
		"tailnet",
		undefined,
		undefined,
		undefined,
	]);
	expect(getHost(c.db, "mini")).toMatchObject({ version: "1.0.0", relay: { account: "work" } });

	learnNetwork(c.db, runner, undefined);
	expect(knownNetwork(c.db, runner)).toBe("any");
	expect(getHost(c.db, "mini")?.relay).toEqual({ ...runner, account: "work" });
});
