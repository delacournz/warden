import { describe, expect, test } from "bun:test";
import type { RelayHost } from "../remote/api.types";
import { hostTransportFailure } from "./remote";
import { isDrainingRefusal, MAC_DRAINING, macRefusal, namedMacWhy } from "./warden-mac";
import { macRow, relayRefuses } from "./warden-mac.testing";

describe("a claim the relay turns away", () => {
	const relayed = {
		name: "warden-mac-1",
		ssh: { hostname: "relay" },
		addedAt: 1,
		relay: { apiUrl: "https://api.warden.test", hostId: "h1" },
	};
	const refused = (text?: string) => {
		const { exitCode, stderr } = relayRefuses(text);
		return hostTransportFailure(relayed, exitCode, stderr) ?? "";
	};

	test("the text is the relay's contract, word for word", () => {
		expect(MAC_DRAINING).toBe("This Warden Mac is stopping and takes no new claims: claim again to get another one");
	});

	test("only a Mac going away means another one", () => {
		expect(isDrainingRefusal(refused())).toBe(true);
		expect(isDrainingRefusal(refused("The relay could not check this Warden Mac: try again"))).toBe(false);
		expect(isDrainingRefusal(MAC_DRAINING)).toBe(false);
		expect(isDrainingRefusal(macRefusal("warden-mac-1", "is stopping"))).toBe(false);
	});
});

describe("a Mac named with --host", () => {
	const why = (state: string) => namedMacWhy(macRow(state) as unknown as RelayHost);
	test.each([
		["draining", "stopping and takes no new claims"],
		["stopping", "stopping and takes no new claims"],
		["requested", "still starting"],
		["creating", "still starting"],
		["booting", "still starting"],
		["stopped", "not running"],
		["failed", "not running"],
	])("%s: %s, and --host auto is the way on", (state, text) => {
		expect(why(state)).toContain(text);
		expect(why(state)).toContain("--host auto");
	});

	test("online takes the claim; a state a newer server has does not", () => {
		expect(why("online")).toBeUndefined();
		expect(why("unknown")).toContain("update warden");
	});
});
