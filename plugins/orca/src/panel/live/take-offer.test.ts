import { expect, test } from "bun:test";
import type { LiveOffer } from "../../live-protocol";
import { onScreen, takeOffer } from "./take-offer";

const OFFER: LiveOffer = { workspaceId: "w1", leaseId: "l_1", name: "phone" };

function setup(world: { here?: string; opening?: boolean; seen?: boolean; taken?: boolean | Error; leaves?: boolean }) {
	const log: string[] = [];
	let here = world.here ?? "w1";
	const done = takeOffer(OFFER, {
		workspaceId: () => here,
		opening: () => world.opening ?? false,
		seen: async () => world.seen ?? true,
		take: async () => {
			log.push("take");
			if (world.leaves) here = "w2";
			if (world.taken instanceof Error) throw world.taken;
			return world.taken ?? true;
		},
		show: ({ leaseId }) => void log.push(`show ${leaseId}`),
	});
	return done.then(() => log);
}

test("a page on screen in that workspace takes a started device and shows it", async () => {
	expect(await setup({})).toEqual(["take", "show l_1"]);
});

test("any other page leaves it for one that can, or for the tab", async () => {
	expect(await setup({ here: "w2" })).toEqual([]);
	expect(await setup({ seen: false })).toEqual([]);
	expect(await setup({ opening: true })).toEqual([]);
});

test("nothing shows when it was taken elsewhere, the worker is gone, or the person just left", async () => {
	expect(await setup({ taken: false })).toEqual(["take"]);
	expect(await setup({ taken: new Error("no worker") })).toEqual(["take"]);
	expect(await setup({ leaves: true })).toEqual(["take"]);
});

test("a page is on screen when it says so and draws", async () => {
	const draws = (run: () => void) => void setTimeout(run, 1);
	expect(await onScreen({ visible: () => true, nextFrame: draws, waitMs: 50 })).toBe(true);
	expect(await onScreen({ visible: () => false, nextFrame: draws, waitMs: 50 })).toBe(false);
	expect(await onScreen({ visible: () => true, nextFrame: () => undefined, waitMs: 5 })).toBe(false);
});
