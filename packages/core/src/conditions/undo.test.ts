import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PLACEHOLDER_PNG } from "../camera-placeholder";
import type { Exec, ExecResult } from "../exec";
import { shellQuote } from "../shell-words";
import { openStore, type Store } from "../store";
import type { Lease, Owner } from "../types";
import { activeConditions, recordCondition } from "./conditions";
import { injectStatePath } from "./inject-state";
import { launchSettingsPath, writeLaunchSettings } from "./launch-settings";
import { passkeyStorePath } from "./passkey-paths";
import { type UndoDeps, undoConditions } from "./undo";

const owner: Owner = { kind: "agent", sessionId: "s1", cwd: "/tmp" };
const UDID = "0A1B2C3D-4E5F-6A7B-8C9D-0E1F2A3B4C5D";
const ADB = ["adb", "-s", "emulator-5554"];

let dir: string;
let store: Store;
let calls: string[][];
let killed: number[];
let alive: Set<number>;
let fail: (cmd: readonly string[]) => boolean;

const ok: ExecResult = { exitCode: 0, stdout: "", stderr: "" };

function deps(): UndoDeps {
	const exec: Exec = async (cmd) => {
		calls.push([...cmd]);
		return fail(cmd) ? { exitCode: 1, stdout: "", stderr: "device offline" } : ok;
	};
	return {
		store,
		exec,
		env: {},
		now: () => 5_000,
		pidAlive: (pid) => alive.has(pid),
		kill: (pid) => {
			killed.push(pid);
			alive.delete(pid);
		},
	};
}

function lease(platform: "ios" | "android", id: string): Lease {
	return store.insertLease({ resource: { kind: "device", platform, id, name: "dev" }, owner, ttlMs: 1000 }, 1);
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "warden-undo-"));
	store = openStore(join(dir, "warden.db"));
	calls = [];
	killed = [];
	alive = new Set();
	fail = () => false;
});

afterEach(() => {
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

describe("undoConditions", () => {
	test("no conditions: runs nothing", async () => {
		const l = lease("ios", UDID);
		const r = await undoConditions(deps(), l);
		expect(r.success).toBe(true);
		expect(calls).toEqual([]);
	});

	test("ios location resets with simctl location clear, then clears the row", async () => {
		const l = lease("ios", UDID);
		recordCondition(store, l.id, "location", { kind: "point", lat: 1, lon: 2 }, 1);
		const r = await undoConditions(deps(), l);
		expect(calls).toEqual([["xcrun", "simctl", "location", UDID, "clear"]]);
		expect(r).toEqual({ success: true, data: { reset: ["location"], killed: [] } });
		expect(activeConditions(store, l.id)).toEqual([]);
	});

	test("ios network has no device state: only owned processes die", async () => {
		const l = lease("ios", UDID);
		alive.add(77);
		recordCondition(store, l.id, "network", { kind: "offline" }, 1, [{ kind: "pid", pid: 77 }]);
		const r = await undoConditions(deps(), l);
		expect(calls).toEqual([]);
		expect(killed).toEqual([77]);
		expect(r).toEqual({ success: true, data: { reset: ["network"], killed: [77] } });
	});

	test("network area calls the injected proxy release; other areas do not", async () => {
		const l = lease("ios", UDID);
		const released: string[] = [];
		const withRelease: UndoDeps = {
			...deps(),
			releaseProxy: async (id) => {
				released.push(id);
				return true;
			},
		};
		recordCondition(store, l.id, "network", { kind: "offline" }, 1);
		recordCondition(store, l.id, "location", { kind: "clear" }, 1);
		const r = await undoConditions(withRelease, l);
		expect(released).toEqual([l.id]);
		expect(r.success).toBe(true);
	});

	test("a failing proxy release keeps the network row and is reported", async () => {
		const l = lease("ios", UDID);
		recordCondition(store, l.id, "network", { kind: "offline" }, 1);
		const r = await undoConditions(
			{
				...deps(),
				releaseProxy: async () => {
					throw new Error("boom");
				},
			},
			l
		);
		expect(r.success).toBe(false);
		expect(activeConditions(store, l.id)).toHaveLength(1);
	});

	test("android network resets speed, delay, airplane mode and proxy", async () => {
		const l = lease("android", "emulator-5554");
		recordCondition(store, l.id, "network", { kind: "preset", preset: "edge" }, 1);
		await undoConditions(deps(), l);
		expect(calls).toEqual([
			[...ADB, "emu", "network", "speed", "full"],
			[...ADB, "emu", "network", "delay", "none"],
			[...ADB, "shell", "cmd", "connectivity", "airplane-mode", "disable"],
			[...ADB, "shell", "settings", "put", "global", "http_proxy", ":0"],
		]);
	});

	test("appearance goes back to what the device had, on both platforms", async () => {
		const ios = lease("ios", UDID);
		recordCondition(store, ios.id, "appearance", { value: "dark", previous: "light" }, 1);
		const droid = lease("android", "emulator-5554");
		recordCondition(store, droid.id, "appearance", { value: "light", previous: "dark" }, 1);
		await undoConditions(deps(), ios);
		await undoConditions(deps(), droid);
		expect(calls).toContainEqual(["xcrun", "simctl", "ui", UDID, "appearance", "light"]);
		expect(calls).toContainEqual([...ADB, "shell", "cmd", "uimode", "night", "yes"]);
		expect(activeConditions(store, ios.id)).toEqual([]);
	});

	test("android battery, a11y and clock resets", async () => {
		const l = lease("android", "emulator-5554");
		recordCondition(store, l.id, "battery", { level: 5 }, 1);
		recordCondition(store, l.id, "a11y", { fontScale: 2 }, 1);
		recordCondition(store, l.id, "clock", { kind: "offset", ms: 1000 }, 1);
		await undoConditions(deps(), l);
		expect(calls).toEqual([
			[...ADB, "shell", "settings", "put", "global", "auto_time", "1"],
			[...ADB, "shell", "cmd", "alarm", "set-time", "5000"],
			[...ADB, "shell", "settings", "put", "system", "font_scale", "1.0"],
			[...ADB, "shell", "settings", "put", "secure", "font_weight_adjustment", "0"],
			[...ADB, "shell", "dumpsys", "battery", "reset"],
		]);
	});

	test("android keyboard reset puts the recorded IMEs back exactly and drops the stash", async () => {
		const l = lease("android", "emulator-5554");
		const enabled = "a.b/.LatinIME;12:c.d/.Voice";
		recordCondition(
			store,
			l.id,
			"keyboard",
			{ mode: "hardware", previousIme: { enabled, default: "a.b/.LatinIME" } },
			1
		);
		const result = await undoConditions(deps(), l);
		expect(result.success).toBe(true);
		expect(calls).toEqual([
			[...ADB, "shell", "settings", "put", "secure", "enabled_input_methods", shellQuote(enabled)],
			[...ADB, "shell", "settings", "put", "secure", "default_input_method", "a.b/.LatinIME"],
			[...ADB, "shell", "settings", "delete", "global", "warden_ime_enabled"],
			[...ADB, "shell", "settings", "delete", "global", "warden_ime_default"],
		]);
	});

	test("android keyboard reset without a recorded state restores from the device-side stash", async () => {
		const l = lease("android", "emulator-5554");
		recordCondition(store, l.id, "keyboard", { mode: "hardware" }, 1);
		const result = await undoConditions(deps(), l);
		expect(result.success).toBe(true);
		expect(calls).toHaveLength(3);
		expect(calls[0]?.slice(0, 5)).toEqual([...ADB, "shell", "sh"]);
		expect(calls[0]?.join(" ")).toContain("warden_ime_enabled");
		expect(calls[1]).toEqual([...ADB, "shell", "settings", "delete", "global", "warden_ime_enabled"]);
	});

	test("ios keyboard has no simctl reset command and its row clears", async () => {
		const l = lease("ios", UDID);
		recordCondition(store, l.id, "keyboard", { mode: "hardware" }, 1);
		const result = await undoConditions(deps(), l);
		expect(result.success).toBe(true);
		expect(calls).toEqual([]);
		expect(activeConditions(store, l.id)).toEqual([]);
	});

	test("android locale puts the timezone back to the recorded one and clears the app locale", async () => {
		const l = lease("android", "emulator-5554");
		recordCondition(
			store,
			l.id,
			"locale",
			{ timezone: "Asia/Tokyo", previousTimezone: "Europe/London", locale: "fr-FR", bundleId: "x.y" },
			1
		);
		await undoConditions(deps(), l);
		expect(calls).toEqual([
			[...ADB, "shell", "cmd", "alarm", "set-timezone", "Europe/London"],
			[...ADB, "shell", "cmd", "locale", "set-app-locales", "x.y", "--locales", "''"],
		]);
	});

	test("android timezone without a recorded previous one goes to the host's", async () => {
		const l = lease("android", "emulator-5554");
		recordCondition(store, l.id, "locale", { timezone: "Asia/Tokyo" }, 1);
		await undoConditions({ ...deps(), hostTimezone: () => "Pacific/Auckland" }, l);
		expect(calls).toEqual([[...ADB, "shell", "cmd", "alarm", "set-timezone", "Pacific/Auckland"]]);
	});

	test("android timezone falls back to the host's when the recorded one is not a timezone id", async () => {
		const l = lease("android", "emulator-5554");
		recordCondition(store, l.id, "locale", { timezone: "Asia/Tokyo", previousTimezone: "not a zone" }, 1);
		await undoConditions({ ...deps(), hostTimezone: () => "Pacific/Auckland" }, l);
		expect(calls).toEqual([[...ADB, "shell", "cmd", "alarm", "set-timezone", "Pacific/Auckland"]]);
	});

	test("ios a11y and battery resets", async () => {
		const l = lease("ios", UDID);
		recordCondition(store, l.id, "a11y", { textSize: "accessibility-large" }, 1);
		recordCondition(store, l.id, "battery", { level: 5, cosmetic: true }, 1);
		await undoConditions(deps(), l);
		expect(calls).toEqual([
			["xcrun", "simctl", "ui", UDID, "content_size", "large"],
			["xcrun", "simctl", "ui", UDID, "increase_contrast", "disabled"],
			["xcrun", "simctl", "status_bar", UDID, "clear"],
		]);
	});

	test("ios a11y deletes only the defaults keys the record holds", async () => {
		const l = lease("ios", UDID);
		recordCondition(store, l.id, "a11y", { reduceMotion: true, screenReader: true, contrast: "increased" }, 1);
		await undoConditions(deps(), l);
		expect(calls).toEqual([
			["xcrun", "simctl", "ui", UDID, "content_size", "large"],
			["xcrun", "simctl", "ui", UDID, "increase_contrast", "disabled"],
			["xcrun", "simctl", "spawn", UDID, "defaults", "delete", "com.apple.Accessibility", "ReduceMotionEnabled"],
			["xcrun", "simctl", "spawn", UDID, "defaults", "delete", "com.apple.Accessibility", "VoiceOverTouchEnabled"],
		]);
	});

	test("ios a11y undo tolerates a defaults key that was never written", async () => {
		const l = lease("ios", UDID);
		recordCondition(store, l.id, "a11y", { boldText: true }, 1);
		fail = () => false;
		const base = deps();
		const exec: Exec = async (cmd) =>
			cmd[4] === "defaults"
				? { exitCode: 1, stdout: "", stderr: "The domain/default pair of (x, y) does not exist" }
				: base.exec(cmd);
		const r = await undoConditions({ ...base, exec }, l);
		expect(r.success).toBe(true);
	});

	test("android a11y resets high contrast text, inversion and the transition scale it set", async () => {
		const l = lease("android", "emulator-5554");
		recordCondition(store, l.id, "a11y", { highContrastText: true, colorInversion: true, reduceMotion: true }, 1);
		await undoConditions(deps(), l);
		expect(calls.slice(2)).toEqual([
			[...ADB, "shell", "settings", "put", "secure", "high_text_contrast_enabled", "0"],
			[...ADB, "shell", "settings", "put", "secure", "accessibility_display_inversion_enabled", "0"],
			[...ADB, "shell", "settings", "put", "global", "transition_animation_scale", "1.0"],
		]);
	});

	test("android TalkBack undo restores the exact previous services and never deletes what warden did not add", async () => {
		const l = lease("android", "emulator-5554");
		recordCondition(
			store,
			l.id,
			"a11y",
			{
				screenReader: true,
				screenReaderPrevious: { services: "com.other/com.other.Svc$Inner", enabled: "1" },
			},
			1
		);
		await undoConditions(deps(), l);
		expect(calls.slice(2)).toEqual([
			[
				...ADB,
				"shell",
				"settings",
				"put",
				"secure",
				"enabled_accessibility_services",
				"'com.other/com.other.Svc$Inner'",
			],
			[...ADB, "shell", "settings", "put", "secure", "accessibility_enabled", "1"],
		]);
	});

	test("android TalkBack undo deletes the keys that were unset before", async () => {
		const l = lease("android", "emulator-5554");
		recordCondition(
			store,
			l.id,
			"a11y",
			{ screenReader: true, screenReaderPrevious: { services: null, enabled: null } },
			1
		);
		await undoConditions(deps(), l);
		expect(calls.slice(2)).toEqual([
			[...ADB, "shell", "settings", "delete", "secure", "enabled_accessibility_services"],
			[...ADB, "shell", "settings", "delete", "secure", "accessibility_enabled"],
		]);
	});

	test("a screenReader record without previous values touches no accessibility service", async () => {
		const l = lease("android", "emulator-5554");
		recordCondition(store, l.id, "a11y", { screenReader: true }, 1);
		await undoConditions(deps(), l);
		expect(calls.slice(2)).toEqual([]);
	});

	test("ios locale removes the staged launch settings", async () => {
		const home = join(dir, "home");
		const path = launchSettingsPath(home, UDID);
		writeLaunchSettings(path, { timezone: "Asia/Tokyo", locale: "fr-FR" });
		const l = lease("ios", UDID);
		recordCondition(store, l.id, "locale", { timezone: "Asia/Tokyo", locale: "fr-FR" }, 1);
		const r = await undoConditions({ ...deps(), env: { WARDEN_HOME: home } }, l);
		expect(r.success).toBe(true);
		expect(existsSync(path)).toBe(false);
		expect(calls).toEqual([]);
	});

	test("only active areas are reset", async () => {
		const l = lease("android", "emulator-5554");
		recordCondition(store, l.id, "battery", { level: 5 }, 1);
		await undoConditions(deps(), l);
		expect(calls).toEqual([[...ADB, "shell", "dumpsys", "battery", "reset"]]);
	});

	test("idempotent: a second undo runs nothing", async () => {
		const l = lease("ios", UDID);
		recordCondition(store, l.id, "location", { kind: "clear" }, 1);
		await undoConditions(deps(), l);
		calls = [];
		const again = await undoConditions(deps(), l);
		expect(again.success).toBe(true);
		expect(calls).toEqual([]);
	});

	test("a failing reset is collected, keeps its row and does not stop the other areas", async () => {
		const l = lease("android", "emulator-5554");
		recordCondition(store, l.id, "network", { kind: "offline" }, 1);
		recordCondition(store, l.id, "battery", { level: 5 }, 1);
		fail = (cmd) => cmd.includes("airplane-mode");
		const r = await undoConditions(deps(), l);
		expect(r.success).toBe(false);
		if (r.success) return;
		expect(r.error.errors[0]).toContain("airplane-mode");
		expect(r.error.errors[0]).toContain("device offline");
		expect(r.error.report.reset).toEqual(["battery"]);
		expect(activeConditions(store, l.id).map((c) => c.area)).toEqual(["network"]);
		expect(calls).toContainEqual([...ADB, "shell", "dumpsys", "battery", "reset"]);
	});

	test("a thrown exec is collected too", async () => {
		const l = lease("ios", UDID);
		recordCondition(store, l.id, "location", { kind: "clear" }, 1);
		const d = deps();
		const r = await undoConditions(
			{
				...d,
				exec: async () => {
					throw new Error("spawn failed");
				},
			},
			l
		);
		expect(r.success).toBe(false);
		if (!r.success) expect(r.error.errors[0]).toContain("spawn failed");
	});

	test("kills only live owned pids", async () => {
		const l = lease("ios", UDID);
		alive.add(10);
		recordCondition(store, l.id, "network", { kind: "offline" }, 1, [
			{ kind: "pid", pid: 10 },
			{ kind: "pid", pid: 11 },
		]);
		const r = await undoConditions(deps(), l);
		expect(killed).toEqual([10]);
		expect(r.success && r.data.killed).toEqual([10]);
	});

	test("never touches a lease that is not a real device lease", async () => {
		const port = store.insertLease({ resource: { kind: "port", port: 8081 }, owner, ttlMs: 1000 }, 1);
		recordCondition(store, port.id, "battery", { level: 5 }, 1);
		const pending = lease("android", "pending:warden-x");
		recordCondition(store, pending.id, "battery", { level: 5 }, 1);
		await undoConditions(deps(), port);
		await undoConditions(deps(), pending);
		expect(calls).toEqual([]);
	});

	test("ios clock writes a neutral state for a still-running injected app", async () => {
		const home = join(dir, "home");
		const path = injectStatePath(home, UDID);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, JSON.stringify({ seq: 7, offline: true, clockOffsetMs: 86_400_000, clockFrozenMs: 1 }));
		const l = lease("ios", UDID);
		recordCondition(store, l.id, "clock", { kind: "offset", ms: 86_400_000 }, 1);
		const res = await undoConditions({ ...deps(), env: { WARDEN_HOME: home } }, l);
		expect(res.success).toBe(true);
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ seq: 8, offline: false, clockOffsetMs: 0, camera: {} });
		expect(activeConditions(store, l.id)).toEqual([]);
	});

	test("ios keyboard release puts software back in a running injected app's state file", async () => {
		const home = join(dir, "home");
		const path = injectStatePath(home, UDID);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, JSON.stringify({ seq: 7, keyboard: "hardware" }));
		const l = lease("ios", UDID);
		recordCondition(store, l.id, "keyboard", { mode: "hardware" }, 1);
		const res = await undoConditions({ ...deps(), env: { WARDEN_HOME: home } }, l);
		expect(res.success).toBe(true);
		expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ seq: 8, keyboard: "software" });
		expect(activeConditions(store, l.id)).toEqual([]);
	});

	test("an ios clock release leaves the keyboard mode in the state file alone", async () => {
		const home = join(dir, "home");
		const path = injectStatePath(home, UDID);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, JSON.stringify({ seq: 7, keyboard: "hardware", clockOffsetMs: 5 }));
		const l = lease("ios", UDID);
		recordCondition(store, l.id, "clock", { kind: "offset", ms: 5 }, 1);
		await undoConditions({ ...deps(), env: { WARDEN_HOME: home } }, l);
		expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ seq: 8, keyboard: "hardware", clockOffsetMs: 0 });
	});

	test("ios camera blanks the injected app's feeds, removes the staged files and clears the row", async () => {
		const home = join(dir, "home");
		const path = injectStatePath(home, UDID);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(
			path,
			JSON.stringify({ seq: 3, offline: false, clockOffsetMs: 0, camera: { back: { kind: "image", path: "/x" } } })
		);
		const feeds = join(home, "camera", UDID);
		mkdirSync(feeds, { recursive: true });
		writeFileSync(join(feeds, "back-abc.png"), "x");
		const l = lease("ios", UDID);
		recordCondition(store, l.id, "camera", { back: { kind: "image", path: join(feeds, "back-abc.png") } }, 1);
		const res = await undoConditions({ ...deps(), env: { WARDEN_HOME: home } }, l);
		expect(res).toEqual({ success: true, data: { reset: ["camera"], killed: [] } });
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ seq: 4, offline: false, clockOffsetMs: 0, camera: {} });
		expect(existsSync(feeds)).toBe(false);
		expect(calls).toEqual([]);
		expect(activeConditions(store, l.id)).toEqual([]);
	});

	test("ios clock with no injected app writes nothing", async () => {
		const home = join(dir, "home");
		const l = lease("ios", UDID);
		recordCondition(store, l.id, "clock", { kind: "offset", ms: 1 }, 1);
		expect((await undoConditions({ ...deps(), env: { WARDEN_HOME: home } }, l)).success).toBe(true);
		expect(existsSync(injectStatePath(home, UDID))).toBe(false);
	});

	test("ios permission resets every service of each granted app (a bare `reset all` skips app grants)", async () => {
		const l = lease("ios", UDID);
		recordCondition(
			store,
			l.id,
			"permission",
			{
				grants: [
					{ bundleId: "x.y", permission: "location", state: "denied" },
					{ bundleId: "x.y", permission: "photos", state: "granted" },
					{ bundleId: "a.b", permission: "camera", state: "denied" },
				],
			},
			1
		);
		await undoConditions(deps(), l);
		expect(calls).toEqual([
			["xcrun", "simctl", "privacy", UDID, "reset", "all", "x.y"],
			["xcrun", "simctl", "privacy", UDID, "reset", "all", "a.b"],
		]);
	});
});

describe("android camera", () => {
	const SERIAL = "emulator-5554";
	const feedDir = () => join(dir, "camera", SERIAL);
	const camDeps = (): UndoDeps => ({ ...deps(), env: { WARDEN_HOME: dir } });

	function stageFeeds(mode: { back?: string; front?: string }): void {
		mkdirSync(feedDir(), { recursive: true });
		writeFileSync(join(feedDir(), "back.png"), "scene");
		writeFileSync(join(feedDir(), "front.png"), "scene");
		for (const name of Object.values(mode)) writeFileSync(join(feedDir(), name), "video");
		if (Object.keys(mode).length > 0) writeFileSync(join(feedDir(), "mode.json"), JSON.stringify(mode));
	}

	test("image mode: both feeds go back to the grey placeholder, no device command, row cleared", async () => {
		stageFeeds({});
		const l = lease("android", SERIAL);
		recordCondition(store, l.id, "camera", { back: { kind: "image", path: "/x/back-1.png" } }, 1);
		const r = await undoConditions(camDeps(), l);
		expect(r).toEqual({ success: true, data: { reset: ["camera"], killed: [] } });
		expect(calls).toEqual([]);
		expect(readFileSync(join(feedDir(), "back.png")).equals(PLACEHOLDER_PNG)).toBe(true);
		expect(readFileSync(join(feedDir(), "front.png")).equals(PLACEHOLDER_PNG)).toBe(true);
		expect(activeConditions(store, l.id)).toEqual([]);
	});

	test("video mode: videos and mode.json removed and the emulator stopped and forgotten, so the next claim boots in image mode", async () => {
		stageFeeds({ back: "back.mp4" });
		store.recordDevice({ platform: "android", id: SERIAL, name: "w", profile: "pixel-10+cam" }, 1);
		store.insertLease({ resource: { kind: "port", port: 5554 }, owner, ttlMs: 1, label: "emulator w" }, 1);
		const l = lease("android", SERIAL);
		recordCondition(store, l.id, "camera", { back: { kind: "video", path: "/x/back.mp4", loop: true } }, 1);
		const r = await undoConditions(camDeps(), l);
		expect(r.success).toBe(true);
		expect(calls).toEqual([[...ADB, "emu", "kill"]]);
		expect(existsSync(join(feedDir(), "mode.json"))).toBe(false);
		expect(existsSync(join(feedDir(), "back.mp4"))).toBe(false);
		expect(readFileSync(join(feedDir(), "back.png")).equals(PLACEHOLDER_PNG)).toBe(true);
		expect(store.listDevices("android")).toEqual([]);
		expect(store.findLeaseByResource({ kind: "port", port: 5554 })).toBeUndefined();
	});

	test("a failed emulator stop keeps the row and the video mode for the retry", async () => {
		stageFeeds({ front: "front.mov" });
		store.recordDevice({ platform: "android", id: SERIAL, name: "w", profile: "pixel-10+cam" }, 1);
		fail = (cmd) => cmd.includes("kill");
		const l = lease("android", SERIAL);
		recordCondition(store, l.id, "camera", { front: { kind: "video", path: "/x/front.mov", loop: true } }, 1);
		const r = await undoConditions(camDeps(), l);
		expect(r.success).toBe(false);
		expect(existsSync(join(feedDir(), "mode.json"))).toBe(true);
		expect(store.listDevices("android")).toHaveLength(1);
		expect(activeConditions(store, l.id)).toHaveLength(1);
	});
});

describe("passkeys", () => {
	const PKG = "nz.co.delacour.warden.passkeys";
	const GMS =
		"com.google.android.gms/com.google.android.gms.auth.api.credentials.credman.service.PasswordAndPasskeyService";

	function seedStore(home: string, device: string): string {
		const path = passkeyStorePath(home, device);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, JSON.stringify({ version: 1, credentials: [] }));
		return path;
	}

	test("ios: turns the authenticator off in a running injected app, removes the store, clears the row", async () => {
		const home = join(dir, "home");
		const state = injectStatePath(home, UDID);
		mkdirSync(dirname(state), { recursive: true });
		writeFileSync(state, JSON.stringify({ seq: 2, passkeys: { mode: "auto", uv: "match", storePath: "/s" } }));
		const store_ = seedStore(home, UDID);
		const l = lease("ios", UDID);
		recordCondition(store, l.id, "passkeys", { mode: "auto", uv: "match" }, 1);
		const res = await undoConditions({ ...deps(), env: { WARDEN_HOME: home } }, l);
		expect(res).toEqual({ success: true, data: { reset: ["passkeys"], killed: [] } });
		const written = JSON.parse(readFileSync(state, "utf8"));
		expect(written.seq).toBe(3);
		expect("passkeys" in written).toBe(false);
		expect(existsSync(store_)).toBe(false);
		expect(calls).toEqual([]);
		expect(activeConditions(store, l.id)).toEqual([]);
	});

	test("ios: releasing another injected area keeps the running app's authenticator on", async () => {
		const home = join(dir, "home");
		const state = injectStatePath(home, UDID);
		mkdirSync(dirname(state), { recursive: true });
		const passkeys = { mode: "cancel", uv: "skip", storePath: "/s" };
		writeFileSync(state, JSON.stringify({ seq: 2, clockOffsetMs: 5, passkeys }));
		const l = lease("ios", UDID);
		recordCondition(store, l.id, "clock", { kind: "offset", ms: 5 }, 1);
		await undoConditions({ ...deps(), env: { WARDEN_HOME: home } }, l);
		expect(JSON.parse(readFileSync(state, "utf8"))).toMatchObject({ seq: 3, clockOffsetMs: 0, passkeys });
	});

	test("android: uninstalls the provider, then puts the recorded provider settings back", async () => {
		const home = join(dir, "home");
		const store_ = seedStore(home, "emulator-5554");
		const l = lease("android", "emulator-5554");
		recordCondition(
			store,
			l.id,
			"passkeys",
			{ mode: "auto", uv: "match", previousProvider: { service: GMS, primary: GMS } },
			1
		);
		const res = await undoConditions({ ...deps(), env: { WARDEN_HOME: home } }, l);
		expect(res.success).toBe(true);
		expect(calls).toEqual([
			[...ADB, "shell", "sh", "-c", `'pm uninstall ${PKG} >/dev/null 2>&1; true'`],
			[...ADB, "shell", "settings", "put", "secure", "credential_service", shellQuote(GMS)],
			[...ADB, "shell", "settings", "put", "secure", "credential_service_primary", shellQuote(GMS)],
		]);
		expect(existsSync(store_)).toBe(false);
		expect(activeConditions(store, l.id)).toEqual([]);
	});

	test("android: a setting that was unset before is deleted, never left blank", async () => {
		const l = lease("android", "emulator-5554");
		recordCondition(
			store,
			l.id,
			"passkeys",
			{ mode: "auto", uv: "match", previousProvider: { service: null, primary: null } },
			1
		);
		await undoConditions(deps(), l);
		expect(calls.slice(1)).toEqual([
			[...ADB, "shell", "settings", "delete", "secure", "credential_service"],
			[...ADB, "shell", "settings", "delete", "secure", "credential_service_primary"],
		]);
	});

	test("android: without recorded settings (provider never enabled) only the uninstall runs", async () => {
		const l = lease("android", "emulator-5554");
		recordCondition(store, l.id, "passkeys", { mode: "auto", uv: "match" }, 1);
		await undoConditions(deps(), l);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.join(" ")).toContain(`pm uninstall ${PKG}`);
	});

	test("android: a failed settings restore keeps the row for the retry", async () => {
		const l = lease("android", "emulator-5554");
		recordCondition(
			store,
			l.id,
			"passkeys",
			{ mode: "auto", uv: "match", previousProvider: { service: GMS, primary: GMS } },
			1
		);
		fail = (cmd) => cmd.includes("credential_service");
		const res = await undoConditions(deps(), l);
		expect(res.success).toBe(false);
		expect(activeConditions(store, l.id)).toHaveLength(1);
	});
});
