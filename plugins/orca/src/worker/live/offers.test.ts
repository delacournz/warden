import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import type { LiveOffer } from "../../live-protocol";
import { createOffers } from "./offers";

const OFFER: LiveOffer = { workspaceId: "w1", leaseId: "l_1", name: "phone" };
let posted: LiveOffer[];
let claims: number;
let free: boolean;
let offers: ReturnType<typeof createOffers>;
const claim = () => {
	claims += 1;
	return free;
};

beforeEach(() => {
	jest.useFakeTimers();
	posted = [];
	claims = 0;
	free = true;
	offers = createOffers({
		post: (offer) => posted.push(offer),
		setTimer: (run, ms) => setTimeout(run, ms),
		clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
	});
});
afterEach(() => {
	jest.useRealTimers();
});

test("the first page to ask gets the device, every other one is told no", async () => {
	const taken = offers.make(OFFER, claim);
	expect(posted).toEqual([OFFER]);
	expect(offers.take(OFFER)).toBe(true);
	expect(offers.take(OFFER)).toBe(false);
	expect(await taken).toBe(true);
	expect(claims).toBe(1);
});

test("nobody answers: it is over after a moment, and a late page is told no", async () => {
	const taken = offers.make(OFFER, claim);
	jest.advanceTimersByTime(5_000);
	expect(await taken).toBe(false);
	expect(offers.take(OFFER)).toBe(false);
	expect(claims).toBe(0);
});

test("a page of another workspace, or for another lease, takes nothing", async () => {
	const taken = offers.make(OFFER, claim);
	expect(offers.take({ ...OFFER, workspaceId: "w2" })).toBe(false);
	expect(offers.take({ ...OFFER, leaseId: "l_2" })).toBe(false);
	expect(offers.take(OFFER)).toBe(true);
	expect(await taken).toBe(true);
});

test("one that something else has overtaken goes to nobody", async () => {
	const taken = offers.make(OFFER, claim);
	free = false;
	expect(offers.take(OFFER)).toBe(false);
	expect(await taken).toBe(false);
});
