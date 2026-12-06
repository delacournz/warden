import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, test } from "../../index";
import { setRunnerTiming } from "../attempt";
import { fixtureLog as log } from "./fake-setup";

// bun's own timeout is the test's + 1.5 s; the runner keeps 0.5 s of that for itself (a 1 s shared budget),
// and allows 1.2 s per hook: 0.8 s of slack each, so a slow host never cuts a single hook short
setRunnerTiming({ bunMarginMs: 1_500, reserveMs: 500, cleanupTimeoutMs: 1_200 });

describe("slow", () => {
	test.use({ timeout: 100, launch: "none" });

	// four hooks of 0.4 s: each fits its own limit, together (1.6 s) they overrun the 1 s shared budget
	for (const n of [1, 2, 3, 4]) {
		afterEach(async () => {
			await sleep(400);
			log(`afterEach ${n} done`);
		});
	}

	test("slow cleanup", () => new Promise<void>(() => undefined));
});

describe("then", () => {
	test.use({ launch: "none" });

	test("next", { timeout: 5_000 }, async () => {
		log("next body");
	});
});
