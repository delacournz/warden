import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, test } from "../../index";
import { setRunnerTiming } from "../attempt";
import { fixtureLog as log } from "./fake-setup";

// bun's own timeout is the test's + 3 s; the runner keeps 0.5 s of that for itself, and allows 1.5 s per hook. The slack
// (0.6 s per hook, ~1.5 s before the shared budget runs out under hook 1) absorbs a loaded CI runner's late timers.
setRunnerTiming({ bunMarginMs: 3_000, reserveMs: 500, cleanupTimeoutMs: 1_500 });

describe("slow", () => {
	test.use({ timeout: 100, launch: "none" });

	// four hooks of 0.9 s: each fits its own limit, together (3.6 s) they overrun bun's 3 s margin
	for (const n of [1, 2, 3, 4]) {
		afterEach(async () => {
			await sleep(900);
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
