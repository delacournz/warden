import { describe, expect, test } from "bun:test";
import type { A11yEventsRead } from "../driver/a11y-events";
import { fakeDriver } from "../driver/driver.testing";
import type { Driver } from "../driver/driver.types";
import type { A11yEvent } from "./a11y.types";
import { countAnnouncements, waitForAnnouncement } from "./announcements";

const ev = (
	kind: A11yEvent["kind"],
	text: string | undefined,
	at = 0,
	politeness?: A11yEvent["politeness"]
): A11yEvent => ({
	kind,
	...(text === undefined ? {} : { text }),
	at,
	source: "uiad",
	...(politeness === undefined ? {} : { politeness }),
});

/** A driver whose a11yEvents answers scripted pages, one per poll, then empty pages at the last cursor. */
function scripted(pages: readonly A11yEventsRead[]) {
	const sinces: (number | undefined)[] = [];
	const driver = Object.assign(fakeDriver({ screens: [] }), {
		async a11yEvents(since?: number) {
			sinces.push(since);
			const page = pages[sinces.length - 1] ?? { events: [], cursor: pages.at(-1)?.cursor ?? 0 };
			return { success: true as const, data: page };
		},
	});
	return { driver, sinces };
}

function clock() {
	let t = 0;
	return {
		now: () => t,
		sleep: async (ms: number) => {
			t += ms;
		},
		elapsed: () => t,
	};
}

describe("waitForAnnouncement", () => {
	test("polls until a matching announcement arrives and hands back the cursor", async () => {
		const { driver, sinces } = scripted([
			{ events: [], cursor: 0 },
			{ events: [ev("screen-changed", undefined), ev("announcement", "Loading")], cursor: 2 },
			{ events: [ev("live-region", "Saved 3 items")], cursor: 3 },
		]);
		const c = clock();
		const out = await waitForAnnouncement(driver, /saved \d/i, { ...c, pollMs: 100, timeoutMs: 1000 });
		expect(out).toMatchObject({ success: true, data: { cursor: 3, event: { text: "Saved 3 items" } } });
		expect(sinces).toEqual([undefined, 0, 2]);
		expect(c.elapsed()).toBe(200);
	});

	test("a string matches by substring and respects since", async () => {
		const { driver, sinces } = scripted([{ events: [ev("announcement", "Done!")], cursor: 9 }]);
		const out = await waitForAnnouncement(driver, "Done", { ...clock(), since: 8 });
		expect(out.success).toBe(true);
		expect(sinces).toEqual([8]);
	});

	test("screen and layout changes never match, only announcements and live regions", async () => {
		const { driver } = scripted([{ events: [ev("screen-changed", "Done")], cursor: 1 }]);
		const out = await waitForAnnouncement(driver, "Done", { ...clock(), timeoutMs: 300, pollMs: 100 });
		expect(out).toMatchObject({ success: false, error: { code: "E_TIMEOUT" } });
	});

	test("times out on the injected clock and names what it saw", async () => {
		const { driver } = scripted([{ events: [ev("announcement", "Other")], cursor: 1 }]);
		const c = clock();
		const out = await waitForAnnouncement(driver, "Never", { ...c, timeoutMs: 500, pollMs: 100 });
		expect(out).toMatchObject({ success: false, error: { code: "E_TIMEOUT", detail: { seen: ["Other"], cursor: 1 } } });
		expect(c.elapsed()).toBe(500);
	});

	test("a driver without the capability is E_UNSUPPORTED; a read error is returned as is", async () => {
		const plain: Driver = fakeDriver({ screens: [] });
		expect(await waitForAnnouncement(plain, "x")).toMatchObject({ success: false, error: { code: "E_UNSUPPORTED" } });
		const failing = Object.assign(fakeDriver({ screens: [] }), {
			a11yEvents: async () => ({
				success: false as const,
				error: { code: "E_UNSUPPORTED" as const, message: "no dylib", retryable: false },
			}),
		});
		expect(await waitForAnnouncement(failing, "x", clock())).toMatchObject({
			success: false,
			error: { message: "no dylib" },
		});
	});
});

describe("waitForAnnouncement filters", () => {
	test("kind and politeness narrow the match", async () => {
		const { driver } = scripted([
			{
				events: [
					ev("announcement", "Saved", 1, "polite"),
					ev("live-region", "Saved", 2, "polite"),
					ev("live-region", "Saved", 3, "assertive"),
				],
				cursor: 3,
			},
		]);
		const out = await waitForAnnouncement(driver, "Saved", {
			...clock(),
			kind: "live-region",
			politeness: "assertive",
		});
		expect(out).toMatchObject({ success: true, data: { event: { at: 3 } } });
	});

	test("a filter nothing passes times out and still names every event seen with kind and politeness", async () => {
		const { driver } = scripted([{ events: [ev("announcement", "Saved", 1, "polite")], cursor: 1 }]);
		const out = await waitForAnnouncement(driver, "Saved", {
			...clock(),
			politeness: "assertive",
			timeoutMs: 200,
			pollMs: 100,
		});
		expect(out).toMatchObject({
			success: false,
			error: {
				code: "E_TIMEOUT",
				detail: { seen: ["Saved"], events: [{ kind: "announcement", text: "Saved", politeness: "polite", at: 1 }] },
			},
		});
	});
});

describe("countAnnouncements", () => {
	test("counts matches until the window passes with no new match, so the count is final", async () => {
		const { driver } = scripted([
			{ events: [ev("announcement", "Count: 1", 1)], cursor: 1 },
			{ events: [ev("announcement", "Count: 2", 2), ev("announcement", "Other", 3)], cursor: 3 },
			{ events: [], cursor: 3 },
			{ events: [ev("announcement", "Count: 3", 4)], cursor: 4 },
		]);
		const c = clock();
		const out = await countAnnouncements(driver, /^Count/, { ...c, pollMs: 100, windowMs: 500, expected: 3 });
		expect(out.success).toBe(true);
		if (!out.success) return;
		expect(out.data.count).toBe(3);
		expect(out.data.matched.map((e) => e.text)).toEqual(["Count: 1", "Count: 2", "Count: 3"]);
		expect(out.data.events.map((e) => e.text)).toEqual(["Count: 1", "Count: 2", "Other", "Count: 3"]);
		expect(out.data.cursor).toBe(4);
		expect(out.data.settled).toBe(true);
		// last match on the 4th read (t=300), then 500 ms of quiet
		expect(c.elapsed()).toBe(800);
	});

	test("waits up to timeoutMs for the first match before the quiet window starts", async () => {
		const pages: A11yEventsRead[] = Array.from({ length: 10 }, (_, i) => ({ events: [], cursor: 0 + i * 0 }));
		pages.push({ events: [ev("live-region", "Done", 5)], cursor: 1 });
		const { driver } = scripted(pages);
		const c = clock();
		const out = await countAnnouncements(driver, "Done", {
			...c,
			pollMs: 100,
			windowMs: 300,
			timeoutMs: 2000,
			expected: 1,
		});
		expect(out).toMatchObject({ success: true, data: { count: 1, settled: true } });
		expect(c.elapsed()).toBe(1300);
	});

	test("expected 0 only waits the quiet window", async () => {
		const { driver } = scripted([{ events: [], cursor: 0 }]);
		const c = clock();
		const out = await countAnnouncements(driver, "x", { ...c, pollMs: 100, windowMs: 400, expected: 0 });
		expect(out).toMatchObject({ success: true, data: { count: 0 } });
		expect(c.elapsed()).toBe(400);
	});

	test("more matches than expected stops at once: the count can only grow", async () => {
		const { driver } = scripted([{ events: [ev("announcement", "a"), ev("announcement", "a")], cursor: 2 }]);
		const c = clock();
		const out = await countAnnouncements(driver, "a", { ...c, windowMs: 1500, expected: 1 });
		expect(out).toMatchObject({ success: true, data: { count: 2 } });
		expect(c.elapsed()).toBe(0);
	});

	test("kind and politeness filter what counts; screen/layout changes never count", async () => {
		const { driver } = scripted([
			{
				events: [
					ev("announcement", "Saved", 1, "polite"),
					ev("announcement", "Saved", 2, "assertive"),
					ev("live-region", "Saved", 3, "assertive"),
					ev("layout-changed", undefined, 4),
				],
				cursor: 4,
			},
		]);
		const out = await countAnnouncements(driver, "Saved", {
			...clock(),
			windowMs: 100,
			kind: "announcement",
			politeness: "assertive",
		});
		expect(out).toMatchObject({ success: true, data: { count: 1, matched: [{ at: 2 }] } });
	});

	test("a ring that lost events reports lost: the count is not final", async () => {
		const { driver } = scripted([{ events: [ev("announcement", "a")], cursor: 300, lost: true }]);
		const out = await countAnnouncements(driver, "a", { ...clock(), windowMs: 100 });
		expect(out).toMatchObject({ success: true, data: { count: 1, lost: true } });
	});

	test("a match that never stops coming gives up at timeoutMs + windowMs, unsettled", async () => {
		let n = 0;
		const driver = Object.assign(fakeDriver({ screens: [] }), {
			async a11yEvents() {
				n++;
				return { success: true as const, data: { events: [ev("announcement", "tick", n)], cursor: n } };
			},
		});
		const c = clock();
		const out = await countAnnouncements(driver, "tick", { ...c, pollMs: 100, windowMs: 300, timeoutMs: 1000 });
		expect(out).toMatchObject({ success: true, data: { settled: false } });
		expect(c.elapsed()).toBe(1300);
	});

	test("respects since and is E_UNSUPPORTED without the capability", async () => {
		const { driver, sinces } = scripted([{ events: [], cursor: 7 }]);
		await countAnnouncements(driver, "x", { ...clock(), since: 7, windowMs: 0 });
		expect(sinces[0]).toBe(7);
		expect(await countAnnouncements(fakeDriver({ screens: [] }), "x")).toMatchObject({
			success: false,
			error: { code: "E_UNSUPPORTED" },
		});
	});
});
