import { expect, test } from "bun:test";
import type { TouchScreen } from "@delacour/warden-e2e/driver/live-touch";
import { fakeExec } from "../testing";
import { createScreenTurn, readDisplayRotation } from "./screen-turn";

const UPRIGHT = { width: 400, height: 900, scale: 2, rotation: 0 } as const;
const settle = () => Bun.sleep(1);

function setup() {
	const world = { now: 0, rotation: 0 as TouchScreen["rotation"], broken: false, reads: 0 };
	const turn = createScreenTurn({
		upright: UPRIGHT,
		read: async () => {
			world.reads += 1;
			return world.broken ? undefined : world.rotation;
		},
		now: () => world.now,
		sleep: async (ms) => {
			world.now += ms;
		},
	});
	return { world, turn };
}

test("a press uses the last answer at once and asks again only when that is seconds old", async () => {
	const { world, turn } = setup();
	await turn.look();
	world.rotation = 90;
	expect(turn.screen().rotation).toBe(0);
	expect(world.reads).toBe(1);
	world.now = 3_000;
	expect(turn.screen().rotation).toBe(0);
	turn.screen();
	expect(world.reads).toBe(2);
	await settle();
	expect(turn.screen()).toEqual({ ...UPRIGHT, rotation: 90 });
});

test("after a turn it looks until the display has turned, or stops where the app does not turn", async () => {
	const { world, turn } = setup();
	await turn.look();
	const turned = turn.follow();
	world.rotation = 270;
	await turned;
	expect(turn.screen().rotation).toBe(270);
	const reads = world.reads;
	await turn.follow();
	expect(world.reads - reads).toBeLessThan(12);
	expect(turn.screen().rotation).toBe(270);
});

test("a failed read keeps what was known", async () => {
	const { world, turn } = setup();
	world.rotation = 180;
	await turn.look();
	world.broken = true;
	await turn.look();
	expect(turn.screen().rotation).toBe(180);
});

test("reads the display, not the setting; a device that does not say is unknown, not upright", async () => {
	const shell = "adb -s emulator-5554 shell dumpsys window displays";
	const read = (stdout: string, exitCode = 0) =>
		readDisplayRotation(fakeExec([[shell, { stdout, exitCode }]]), "adb", "emulator-5554");
	expect(await read("    mCurrentRotation=ROTATION_270\n")).toBe(270);
	expect(await read("    mCurrentRotation=ROTATION_0\n")).toBe(0);
	expect(await read("")).toBeUndefined();
	expect(await read("mCurrentRotation=ROTATION_90", 1)).toBeUndefined();
});
