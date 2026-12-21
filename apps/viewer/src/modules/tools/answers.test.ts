import { describe, expect, test } from "bun:test";
import type { DeviceConditions } from "../../core/api/conditions.types.ts";
import { createAnswers } from "./answers.ts";

const line = (id?: string): DeviceConditions => ({
	...(id === undefined ? {} : { id }),
	platform: "ios",
	a11y: {},
	permissions: {},
	changed: [],
	skipped: [],
});

describe("createAnswers", () => {
	test("every line reaches each listener in order, even two in one tick", () => {
		const answers = createAnswers();
		const seen: (string | undefined)[] = [];
		answers.subscribe((c) => seen.push(c.id));
		answers.publish(line("vt-1"));
		answers.publish(line("vt-2"));
		answers.publish(line());
		expect(seen).toEqual(["vt-1", "vt-2", undefined]);
	});

	test("an unsubscribed listener hears nothing more", () => {
		const answers = createAnswers();
		const seen: (string | undefined)[] = [];
		const stop = answers.subscribe((c) => seen.push(c.id));
		answers.publish(line("vt-1"));
		stop();
		answers.publish(line("vt-2"));
		expect(seen).toEqual(["vt-1"]);
	});
});
