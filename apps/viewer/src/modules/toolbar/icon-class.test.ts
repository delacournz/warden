import { describe, expect, test } from "bun:test";
import { iconButtonClass } from "./icon-class.ts";

const classes = (value: string) => value.split(/\s+/).filter(Boolean);

describe("iconButtonClass", () => {
	test("a dock button is a full circle, its focus ring included", () => {
		const round = classes(iconButtonClass({ round: true }));
		expect(round).toContain("rounded-full!");
		expect(round).toContain("before:rounded-full!");
	});

	test("a titlebar button keeps the default corner", () => {
		expect(iconButtonClass({})).not.toContain("rounded-full");
	});

	test("a destructive button hovers red; a plain one does not", () => {
		expect(classes(iconButtonClass({ destructive: true }))).toContain("hover:text-destructive");
		expect(iconButtonClass({})).not.toContain("destructive");
	});

	test("every icon button is quiet until hovered", () => {
		expect(classes(iconButtonClass({ round: true }))).toContain("text-muted-foreground");
		expect(classes(iconButtonClass({}))).toContain("hover:text-foreground");
	});
});
