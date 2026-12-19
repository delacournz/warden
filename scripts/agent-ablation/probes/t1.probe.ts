import { describe, expect, test } from "bun:test";
import { el } from "../driver/driver.testing";
import { E2eError } from "../errors";
import { createScreen } from "../screen/screen";
import { staticDriver, testHost } from "../screen/screen.testing";
import { LocatorAssertions } from "./matchers";

type Sel = { toBeSelected: (o?: { selected?: unknown; timeout?: number }) => Promise<void> };
async function failure(p: Promise<unknown>): Promise<E2eError> {
	try {
		await p;
	} catch (e) {
		if (e instanceof E2eError) return e;
		throw e;
	}
	throw new Error("did not reject");
}
function setup(negate = false) {
	const screen = createScreen(
		testHost(
			staticDriver([el("tab", { id: "on", label: "Home", selected: true }), el("tab", { id: "off", label: "Shop" })])
		)
	);
	const that = (id: string) => new LocatorAssertions(screen.getByTestId(id), { negate }) as unknown as Sel;
	return { screen, that };
}
describe("probe t1", () => {
	test("P1 toBeSelected passes on a selected node", async () => {
		await setup().that("on").toBeSelected();
	});
	test("P2 toBeSelected fails on an unselected node with expected/received", async () => {
		const e = await failure(setup().that("off").toBeSelected({ timeout: 100 }));
		expect(e.message.toLowerCase()).toContain("selected");
	});
	test("P3 { selected: false } expects not selected", async () => {
		await setup().that("off").toBeSelected({ selected: false });
		await failure(setup().that("on").toBeSelected({ selected: false, timeout: 100 }));
	});
	test("P4 negation and bad options", async () => {
		await setup(true).that("off").toBeSelected();
		expect((await failure(setup().that("on").toBeSelected({ selected: "no" }))).code).toBe("INVALID_ARGUMENT");
	});
	test("P5 locator.isSelected()", async () => {
		const { screen } = setup();
		const loc = (id: string) => screen.getByTestId(id) as unknown as { isSelected: () => Promise<boolean> };
		expect(await loc("on").isSelected()).toBe(true);
		expect(await loc("off").isSelected()).toBe(false);
	});
});
