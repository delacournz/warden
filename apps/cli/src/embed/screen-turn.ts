import type { Exec } from "@delacour/warden-core/exec";
import type { TouchScreen } from "@delacour/warden-e2e/driver/live-touch";

type Rotation = TouchScreen["rotation"];

/**
 * How an Android display is turned now, in degrees. Not `user_rotation`, which is only asked for: an app that stays
 * upright keeps the display at 0 on a phone held sideways. Through adb and not the driver, whose calls wait in line
 * with the touches. Undefined when the device does not say.
 */
export async function readDisplayRotation(exec: Exec, adb: string, serial: string): Promise<Rotation | undefined> {
	const script = "dumpsys window displays | grep -m 1 mCurrentRotation=";
	const { exitCode, stdout } = await exec([adb, "-s", serial, "shell", script], { timeoutMs: READ_MS });
	const degrees = exitCode === 0 ? Number(/ROTATION_(\d+)/.exec(stdout)?.[1]) : Number.NaN;
	return ([0, 90, 180, 270] as const).find((known) => known === degrees);
}

const READ_MS = 5_000;
/** An answer older than this is asked for again at the next press. */
const STALE_MS = 2_000;
/** A turn the viewer asked for shows after an animation, or never: an app may stay upright. */
const FOLLOW_MS = 2_000;
const FOLLOW_STEP_MS = 200;

export type ScreenTurn = {
	/** The screen touches go to, as last seen. Never waits: a stale answer is used once more while a new one is read. */
	screen(): TouchScreen;
	look(): Promise<void>;
	/** Looks until the display has turned, for a moment at most. */
	follow(): Promise<void>;
};

/** Which way the display is turned, for touches that come in the upright device's points and go to the turned one. */
export function createScreenTurn(deps: {
	upright: TouchScreen;
	read: () => Promise<Rotation | undefined>;
	now: () => number;
	sleep: (ms: number) => Promise<void>;
}): ScreenTurn {
	let rotation: Rotation = 0;
	let readAt = Number.NEGATIVE_INFINITY;

	const look = async () => {
		readAt = deps.now();
		rotation = (await deps.read()) ?? rotation;
	};
	return {
		look,
		screen() {
			if (deps.now() - readAt > STALE_MS) void look();
			return { ...deps.upright, rotation };
		},
		async follow() {
			const before = rotation;
			const until = deps.now() + FOLLOW_MS;
			while (rotation === before && deps.now() < until) {
				await deps.sleep(FOLLOW_STEP_MS);
				await look();
			}
		},
	};
}
