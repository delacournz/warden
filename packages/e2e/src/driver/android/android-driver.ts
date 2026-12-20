import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { LatLon } from "@delacour/warden-core/conditions/conditions.types";
import type { Exec } from "@delacour/warden-core/exec";
import { parseFingerprintEnrolled } from "@delacour/warden-core/golden/android-biometrics";
import { shellCommand } from "@delacour/warden-core/shell-words";
import { wardenHome } from "@delacour/warden-core/store";
import { atfAudit } from "../../a11y/native/atf";
import { centre } from "../../alert-buttons";
import type { ConditionSink } from "../../conditions/condition-events";
import { planRoute } from "../../conditions/location-plan";
import { type RouteTicker, realTickerClock, startRouteTicker, type TickerClock } from "../../conditions/route-ticker";
import { type Scheduler, startFlap } from "../../conditions/scheduler";
import type { ReadsA11yEvents } from "../a11y-events";
import type { ClockRecorder } from "../clock-recorder";
import type {
	AlertInfo,
	BiometricState,
	Driver,
	DriverCapabilities,
	DriverError,
	DriverResult,
	Element,
	HardwareButton,
	HealthInfo,
	KeyName,
	Logger,
	Modifier,
	Orientation,
	Point,
	ScreenInfo,
	Snapshot,
} from "../driver.types";
import type { ActsOnElements } from "../element-actions";
import { driverErr } from "../errors";
import { DEFAULT_RADIUS, type GesturePlan, pinchPlan, planGesture, rotatePlan } from "../gesture-geometry";
import type { LiveTouch } from "../live-touch";
import type { AuditsNatively, NativeAuditOptions } from "../native-audit";
import type { NetworkProxyPort } from "../network-proxy";
import type { DetectsAlerts } from "../observation-cache";
import { physicalConditionOps } from "../physical-conditions";
import type { DrivesScreenReader } from "../screen-reader";
import {
	DEFAULT_SETTLE_QUIET_MS,
	DEFAULT_SETTLE_TIMEOUT_MS,
	type SettleDetail,
	settleByHash,
	snapshotHash,
} from "../settle";
import { noteSpanDetail } from "../span-detail";
import type { RepeatingKeys, SelectsAll, SetsText } from "../typing";
import { type AdbSession, openAdbSession, type SpawnAdb } from "./adb-session";
import { detectAlert } from "./android-alert";
import { type AnimationGuard, disableAnimations } from "./android-animations";
import { createAppCommands } from "./android-app";
import {
	buttonKeycode,
	DRAG_STEPS,
	dragMotionCommand,
	dumpsysFingerprintArgv,
	emuFingerTouchArgv,
	GESTURE_LINE_MAX_MOVES,
	geoFixArgv,
	geoFixFailure,
	gestureMotionCommand,
	getpropArgv,
	isEmulatorSerial,
	keycombinationArgv,
	keyeventArgv,
	keyNameKeycode,
	keyRepeatArgvs,
	longPressArgv,
	MOTIONEVENT_MIN_SDK,
	modifierKeycode,
	rotationArgvs,
	SELECT_ALL_MIN_SDK,
	screencapArgv,
	selectAllArgv,
	swipeArgv,
	tapArgv,
	textArgvs,
	UNENROLLED_FINGER_ID,
	uimodeGetArgv,
	uimodeSetArgv,
	userRotationArgv,
} from "./android-argv";
import { createAndroidCamera } from "./android-camera";
import { type AndroidCameraHost, createAndroidCameraHost } from "./android-camera-host";
import { applyAndroidClock } from "./android-clock";
import {
	type Clock,
	hierarchyRotation,
	orientationToRotation,
	readScreen,
	realClock,
	rotatedScreen,
	rotationToOrientation,
	runChecked,
	waitForBoot,
} from "./android-device";
import { createDumper, type DumpRoute } from "./android-dump";
import { createAndroidNetwork } from "./android-network";
import { createSettingsGuard, type PhoneFacts, preparePhone, type SettingsGuard } from "./android-phone";
import { createScreenReaderOps } from "./android-screen-reader";
import { createAndroidSettings } from "./android-settings";
import { type AndroidStateStore, forSdk, patchFor } from "./android-state";
import { ensureAtfJar } from "./atf-device";
import { type AndroidPasskeys, createAndroidPasskeys } from "./passkeys";
import { createUiadBackend, type UiadOptions } from "./uiad-backend";
import { UIAD_MIN_SDK } from "./uiad-device";
import { createUiadOps, type UiadOps } from "./uiad-ops";
import { interactiveFilter, parseUiautomatorXml, UiautomatorParseError } from "./uiautomator";

/** Binary-safe host process runner (screenshots); `Exec` is text-only. */
export type ExecBinary = (
	argv: readonly string[],
	opts?: { timeoutMs?: number }
) => Promise<{ exitCode: number; stdout: Uint8Array }>;

/** Default {@link ExecBinary}: `Bun.spawn`, stderr dropped, never throws (a spawn failure is exit 127). */
export const bunExecBinary: ExecBinary = async (argv, opts = {}) => {
	try {
		const proc = Bun.spawn([...argv], { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: opts.timeoutMs });
		const [bytes, exitCode] = await Promise.all([new Response(proc.stdout).arrayBuffer(), proc.exited]);
		return { exitCode, stdout: new Uint8Array(bytes) };
	} catch {
		return { exitCode: 127, stdout: new Uint8Array() };
	}
};

export type AndroidDriverOptions = {
	serial: string;
	/** path of the `adb` binary (`androidTools(env).adb`) */
	adb: string;
	/** text-only host runner (`bunExec` in production): `adb install`, the `exec-out` dump route */
	exec: Exec;
	/** override how the resident shell is spawned (tests) */
	spawn?: SpawnAdb;
	log?: Logger;
	/** the lease's shaping proxy: loss and per-host faults route through it (`createAndroidNetwork`); without it loss stays in `needsProxy` */
	networkProxy?: NetworkProxyPort;
	/** told about every successful `clock` op, so the lease records the `clock` area (`leaseClockRecorder`) */
	clockRecorder?: ClockRecorder;
	/** skip `wm size`/`wm density` */
	screen?: ScreenInfo;
	/** binary runner for screenshots, default {@link bunExecBinary} */
	execBinary?: ExecBinary;
	/** injectable clock for boot polling and settle (default real time) */
	clock?: Clock;
	/** the dump route that worked last time (a `warden ui` call is a fresh process; skips probing the others) */
	dumpRoute?: DumpRoute;
	/** told when a dump route is first found to work or changes (`state`, when given, saves it too) */
	onDumpRoute?: (route: DumpRoute) => void;
	/**
	 * What warden remembers about this device between processes (`$WARDEN_HOME/android/<serial>.json`): the dump
	 * route that worked, and the animation scales to put back when the driver closes. Omit it and nothing is saved.
	 */
	state?: AndroidStateStore;
	/** the app under test: `app.openUrl` is addressed to it (`am start -p`), so no other app or chooser takes the link */
	appPackage?: string;
	/**
	 * Packages besides `appPackage` that warden installed on this device (the `installs` table). On a physical phone
	 * only these may be uninstalled or have their data cleared; anything else is `E_REFUSED` (`physical_protected`).
	 */
	ownedPackages?: readonly string[];
	/** how long to wait for `sys.boot_completed`, default 30 s */
	bootTimeoutMs?: number;
	/**
	 * Use the resident UiAutomation server (`warden-uiad`) for snapshots, settle and input, with `uiautomator dump`
	 * and `input` as the fallback for any call it cannot do. Off unless given: `true` for the defaults, or the seams
	 * (a fake spawn, a fake dex push) a test replaces. API 26 and up only.
	 */
	uiad?: boolean | UiadOptions;
	/** pacing of in-process location routes (default real time); tests pass a fake */
	tickerClock?: TickerClock;
	/** told about every network flap transition (the `condition` events of `results.jsonl`) */
	conditionSink?: ConditionSink;
	/** warden's home, where a camera emulator's feeds live (default `$WARDEN_HOME`, else `~/.warden`) */
	wardenHome?: string;
	/** the camera op's view of warden's store and provider (default: the real ones, opened on first use) */
	cameraHost?: AndroidCameraHost;
};

/** What the dump-and-`input` driver reports; with the server on, `unicodeText` and `nativeSettle` are true. */
const CAPABILITIES: DriverCapabilities = {
	pinch: false,
	maxPointers: 0,
	unicodeText: false,
	nativeSettle: false,
	alerts: true,
	reachability: true,
};

/** `uiautomator dump` waits for this long without accessibility events before it reads the screen. */
const DUMP_IDLE_MS = 1_000;
/** ...and stops waiting after this long, dumping a screen that never went idle. */
const DUMP_IDLE_TIMEOUT_MS = 10_000;
/** uiautomator fails transiently (`null root node`) while a window is opening; a few quick retries ride it out. */
const SNAPSHOT_ATTEMPTS = 3;
const INPUT_TEXT_BASE_MS = 10_000;
const INPUT_TEXT_PIECE_MS = 8_000;
const SNAPSHOT_RETRY_MS = 400;
/** Credential Manager sheets answered in a row by one look at the screen (create, then maybe a chooser), and the wait after each tap. */
const PASSKEY_SHEET_ROUNDS = 3;
const PASSKEY_SHEET_SETTLE_MS = 600;
const SCREENSHOT_TIMEOUT_MS = 10_000;
const DRAG_PRESS_MS = 500;
const DRAG_MOVE_MS = 600;
/** worst case for one `input motionevent` process start under load */
const DRAG_PROCESS_BUDGET_MS = 3_000;
const GEO_FIX_MS = 10_000;
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47];

const unit = { success: true as const, data: undefined };

/** Deepest hittable element containing `point` (later in preorder wins ties: drawn on top); else deepest any. */
export function elementAt(flat: readonly Element[], point: Point): Element | null {
	const inside = flat.filter(
		(e) =>
			point.x >= e.frame.x &&
			point.x < e.frame.x + e.frame.width &&
			point.y >= e.frame.y &&
			point.y < e.frame.y + e.frame.height
	);
	const deepest = (list: readonly Element[]): Element | undefined =>
		list.reduce<Element | undefined>((best, e) => (best === undefined || e.depth >= best.depth ? e : best), undefined);
	return deepest(inside.filter((e) => e.hittable)) ?? deepest(inside) ?? null;
}

/** Waits for boot, wakes a physical phone and reads the screen size: what `openAndroidDriver` needs before it changes anything. */
async function bootAndProbe(
	options: AndroidDriverOptions,
	session: AdbSession,
	clock: Clock
): DriverResult<{ sdk: number | undefined; phone: PhoneFacts | undefined; screen: ScreenInfo }> {
	const { serial, log } = options;
	const booted = await waitForBoot(session, serial, clock, {
		...(options.bootTimeoutMs !== undefined ? { timeoutMs: options.bootTimeoutMs } : {}),
		...(log ? { log } : {}),
	});
	if (!booted.success) return booted;
	const sdk = booted.data.sdk;
	const phone = booted.data.physical;
	if (phone) {
		const awake = await preparePhone(session, clock, phone, log);
		if (!awake.success) return awake;
	}
	const probed = options.screen ?? booted.data.screen;
	const screen = probed ? { success: true as const, data: probed } : await readScreen(session, serial);
	if (!screen.success) return screen;
	return { success: true, data: { sdk, phone, screen: screen.data } };
}

/**
 * Android `Driver`: one resident `adb shell` (inputs, `am`, `pm`, dumps), host `adb` for install and
 * `exec-out` (binary screenshots never touch the session). `settle` is implemented here over snapshots (one dump,
 * or `settleByHash` for a long quiet window), so the TS layer needs no fallback (`nativeSettle: false`). The
 * animation scales it turns off on open are put back by `close`.
 */
export async function openAndroidDriver(options: AndroidDriverOptions): DriverResult<Driver> {
	const { serial, adb, log } = options;
	const clock = options.clock ?? realClock;
	const execBinary = options.execBinary ?? bunExecBinary;
	const session = openAdbSession({
		adb,
		serial,
		...(options.spawn ? { spawn: options.spawn } : {}),
		...(log ? { log } : {}),
	});

	const failed = async (error: DriverError): DriverResult<never> => {
		await session.close();
		return { success: false, error };
	};

	const savedState = options.state?.read(serial);
	const probed = await bootAndProbe(options, session, clock);
	if (!probed.success) return failed(probed.error);
	const { sdk, phone, screen } = probed.data;
	const saved = forSdk((await savedState) ?? {}, sdk);
	const animations = await disableAnimations({
		session,
		serial,
		sdk,
		pending: saved.animations,
		...(options.state ? { state: options.state } : {}),
		...(log ? { log } : {}),
	});
	const settings = phone
		? await createSettingsGuard({
				session,
				serial,
				sdk,
				pending: { rotation: saved.rotation, uimode: saved.uimode },
				...(options.state ? { state: options.state } : {}),
				...(log ? { log } : {}),
			})
		: undefined;
	return {
		success: true,
		data: buildDriver(options, session, screen, clock, execBinary, {
			sdk,
			savedRoute: saved.dumpRoute,
			savedUiadUnsupported: saved.uiadUnsupported,
			animations,
			settings,
			physical: phone !== undefined,
		}),
	};
}

/** What `openAndroidDriver` learned about the device that the driver needs: its API level, saved route, animation guard. */
type DeviceFacts = {
	sdk: number | undefined;
	savedRoute: DumpRoute | undefined;
	/** the `warden-uiad` build a past process found cannot run on this device */
	savedUiadUnsupported: string | undefined;
	animations: AnimationGuard;
	/** a physical phone's rotation / night-mode guard; undefined on an emulator */
	settings: SettingsGuard | undefined;
	physical: boolean;
};

/**
 * The resident server's ops, when the caller asked for it and the device runs an API level it is built for;
 * `undefined` means the dump and `input` do everything. A start that can never work on this device is written to
 * the state file (`uiadUnsupported`) so the next process does not try it.
 */
function openUiad(input: {
	options: AndroidDriverOptions;
	session: AdbSession;
	baseScreen: ScreenInfo;
	clock: Clock;
	facts: DeviceFacts;
	saving: Promise<void>[];
}): UiadOps | undefined {
	const { options, session, baseScreen, clock, facts, saving } = input;
	const { sdk } = facts;
	const asked = options.uiad === true ? {} : options.uiad || undefined;
	if (asked === undefined || sdk === undefined || sdk < UIAD_MIN_SDK) return undefined;
	const { serial, adb, log, state } = options;
	const backend = createUiadBackend({
		session,
		adb,
		serial,
		clock,
		options: asked,
		...(log ? { log } : {}),
		...(facts.savedUiadUnsupported !== undefined ? { unsupportedBuild: facts.savedUiadUnsupported } : {}),
		onUnsupported: (buildId) => {
			if (state) saving.push(state.update(serial, patchFor(sdk, { uiadUnsupported: buildId })));
		},
	});
	return createUiadOps({
		backend,
		baseScreen,
		clock,
		...(log ? { log } : {}),
		atf: () => ensureAtfJar({ session, adb, serial, ...(log ? { log } : {}) }),
	});
}

/** `dumper.dump()`, retried while uiautomator is unavailable (`SNAPSHOT_ATTEMPTS` tries in all). */
async function dumpWithRetry(
	dumper: ReturnType<typeof createDumper>,
	clock: Clock,
	log: Logger | undefined
): ReturnType<ReturnType<typeof createDumper>["dump"]> {
	let dumped = await dumper.dump();
	for (
		let attempt = 1;
		attempt < SNAPSHOT_ATTEMPTS && !dumped.success && dumped.error.code === "E_AX_UNAVAILABLE";
		attempt++
	) {
		log?.(`uiautomator unavailable, retrying (${attempt}/${SNAPSHOT_ATTEMPTS - 1})`);
		await clock.sleep(SNAPSHOT_RETRY_MS);
		dumped = await dumper.dump();
	}
	return dumped;
}

/** A `uiautomator dump` as a snapshot; XML that does not parse is `E_AX_UNAVAILABLE`. */
function parseDump(xml: string, baseScreen: ScreenInfo, clock: Clock): Awaited<DriverResult<Snapshot>> {
	const rotation = hierarchyRotation(xml);
	const screen = rotatedScreen(baseScreen, rotation);
	let parsed: ReturnType<typeof parseUiautomatorXml>;
	try {
		parsed = parseUiautomatorXml(xml, screen);
	} catch (error) {
		if (error instanceof UiautomatorParseError) return driverErr("E_AX_UNAVAILABLE", error.message);
		throw error;
	}
	return {
		success: true,
		data: {
			platform: "android",
			backend: "uiautomator",
			takenAt: clock.now(),
			screen,
			...parsed,
			truncated: false,
		},
	};
}

/** `emu finger touch <id>`: presents a fingerprint to the sensor. */
async function touchSensor(exec: Exec, adb: string, serial: string, fingerId: number): DriverResult<void> {
	const touched = await exec(emuFingerTouchArgv(adb, serial, fingerId), { timeoutMs: 10_000 });
	// the console answers `KO: …` (and some builds still exit 0) when the sensor is missing
	if (touched.exitCode === 0 && !/^KO\b/m.test(touched.stdout)) return { success: true, data: undefined };
	return driverErr("E_IO", `adb emu finger touch failed: ${`${touched.stdout}${touched.stderr}`.trim().slice(0, 200)}`);
}

/**
 * `emu finger touch <id>` on the emulator console presents a fingerprint (id 1 is the enrolled one, 99 matches
 * nothing); `dumpsys fingerprint` says whether any is enrolled. Enrollment itself is baked into the golden snapshot.
 */
function biometricsOp(session: AdbSession, exec: Exec, adb: string, serial: string): Driver["biometrics"] {
	return async (op) => {
		if (!isEmulatorSerial(serial)) {
			return driverErr("E_UNSUPPORTED", `biometrics need an emulator, not the physical device ${serial}`);
		}
		if (op === "enroll" || op === "unenroll" || op === "reenroll") {
			return driverErr(
				"E_UNSUPPORTED",
				`Android fingerprint enrollment comes from the golden snapshot (profile \`biometrics: true\`); \`${op}\` is not available at run time`
			);
		}
		if (op !== "status") {
			const touched = await touchSensor(exec, adb, serial, op === "match" ? 1 : UNENROLLED_FINGER_ID);
			if (!touched.success) return touched;
		}
		const dump = await runChecked(session, shellCommand(dumpsysFingerprintArgv()), "E_UNSUPPORTED");
		if (!dump.success) return dump;
		const state: BiometricState = { enrolled: parseFingerprintEnrolled(dump.data), modality: "fingerprint" };
		return { success: true, data: state };
	};
}

/** The driver's capabilities: wider while the resident server is on, else limited by what `input` can inject. */
function capabilitiesOf(serverOn: boolean, shellPointers: 0 | 1 | 2): DriverCapabilities {
	return serverOn
		? { ...CAPABILITIES, pinch: true, maxPointers: 2, unicodeText: true, nativeSettle: true }
		: { ...CAPABILITIES, maxPointers: shellPointers };
}

/** The `uiautomator dump` runner; a route it settles on is reported to the caller and saved to the state file. */
function openDumper(
	options: AndroidDriverOptions,
	session: AdbSession,
	facts: DeviceFacts,
	saving: Promise<void>[]
): ReturnType<typeof createDumper> {
	const { serial, adb, exec, log } = options;
	const { sdk } = facts;
	const initialRoute = options.dumpRoute ?? facts.savedRoute;
	return createDumper({
		session,
		exec,
		adb,
		serial,
		...(sdk !== undefined ? { sdk } : {}),
		...(log ? { log } : {}),
		...(initialRoute ? { initialRoute } : {}),
		onRoute: (route) => {
			options.onDumpRoute?.(route);
			if (options.state) saving.push(options.state.update(serial, patchFor(sdk, { dumpRoute: route })));
		},
	});
}

function buildDriver(
	options: AndroidDriverOptions,
	session: AdbSession,
	baseScreen: ScreenInfo,
	clock: Clock,
	execBinary: ExecBinary,
	facts: DeviceFacts
): Driver &
	RepeatingKeys &
	DetectsAlerts &
	Partial<SelectsAll> &
	Partial<SetsText> &
	Partial<LiveTouch> &
	Partial<ReadsA11yEvents> &
	Partial<DrivesScreenReader> &
	Partial<ActsOnElements> &
	Partial<AuditsNatively> {
	const { serial, adb, exec, log } = options;
	const { sdk } = facts;
	const saving: Promise<void>[] = [];
	const dumper = openDumper(options, session, facts, saving);

	const uiad = openUiad({ options, session, baseScreen, clock, facts, saving });

	async function dumpSnapshot(): DriverResult<Snapshot> {
		noteSpanDetail("backend", "dump");
		const dumped = await dumpWithRetry(dumper, clock, log);
		if (!dumped.success) return dumped;
		return parseDump(dumped.data.xml, baseScreen, clock);
	}

	const readSnapshot = async (): DriverResult<Snapshot> => (await uiad?.snapshot()) ?? dumpSnapshot();

	/** Set once the driver is built (not on a phone): answers the Credential Manager sheet a passkey call puts up. */
	let passkeyKit: AndroidPasskeys | undefined;

	/**
	 * Any look at the screen that finds the Credential Manager sheet while the virtual authenticator is on answers it
	 * first (`passkeys-sheet.ts`: continue / choose / dismiss per mode), so a spec or `warden ui` waiting on the app
	 * never sees it. A sheet is a few taps at most; the loop is bounded.
	 */
	async function answerPasskeySheets(first: Awaited<DriverResult<Snapshot>>): DriverResult<Snapshot> {
		let taken = first;
		for (let round = 0; round < PASSKEY_SHEET_ROUNDS && taken.success; round++) {
			const action = await passkeyKit?.sheetFor(taken.data.flat);
			if (action === undefined || action.do !== "tap") return taken;
			log?.(`passkey sheet: ${action.why}`);
			const tapped = await tap(centre(action.element));
			if (!tapped.success) return tapped;
			await clock.sleep(PASSKEY_SHEET_SETTLE_MS);
			taken = await readSnapshot();
		}
		return taken;
	}

	/** The server's snapshot when it is running (tens of ms); else, or when it cannot be used, `uiautomator dump` (about 2 s). */
	async function takeSnapshot(): DriverResult<Snapshot> {
		const taken = await readSnapshot();
		return passkeyKit === undefined ? taken : answerPasskeySheets(taken);
	}

	const input = async (cmd: string, timeoutMs?: number): DriverResult<void> => {
		const res = await runChecked(session, cmd, "E_HID", timeoutMs);
		return res.success ? unit : res;
	};

	const snapshot: Driver["snapshot"] = async (opts) => {
		if (opts?.backend !== undefined && opts.backend !== "uiautomator") {
			return driverErr("E_UNSUPPORTED", `Android only has the uiautomator backend, not ${opts.backend}`);
		}
		const taken = await takeSnapshot();
		if (!taken.success || !opts?.interactiveOnly) return taken;
		return { success: true, data: { ...taken.data, ...interactiveFilter(taken.data.elements) } };
	};

	/**
	 * A hit-test is a whole dump: it never reuses an earlier snapshot. Its one caller, the read-back after a `fill`,
	 * needs each read to be a new look at the field (a stale one defeats the check that the value held); screen reads
	 * that can share a snapshot go through the runtime's observation cache (`observation-cache.ts`) instead.
	 */
	const elementAtPoint: Driver["elementAtPoint"] = async (point) => {
		const snap = await takeSnapshot();
		return snap.success ? { success: true, data: elementAt(snap.data.flat, point) } : snap;
	};

	const tap: Driver["tap"] = async (point, opts) => {
		const t0 = clock.now();
		const count = Math.max(1, opts?.count ?? 1);
		const once = opts?.durationMs ? longPressArgv(point, opts.durationMs) : tapArgv(point);
		const res =
			(await uiad?.tap(point, { count, ...(opts?.durationMs ? { durationMs: opts.durationMs } : {}) })) ??
			(await input(Array.from({ length: count }, () => shellCommand(once)).join("; ")));
		log?.(`tap ${Math.round(point.x)},${Math.round(point.y)} x${count} in ${clock.now() - t0}ms`);
		return res;
	};

	const typeText: Driver["typeText"] = async (text) => {
		const fast = text === "" ? undefined : await uiad?.typeText(text);
		if (fast !== undefined) return fast;
		const argvs = textArgvs(text);
		if (!argvs.success) return argvs;
		if (argvs.data.length === 0) return unit;
		// every `input text` is its own JVM start (hundreds of ms, seconds under load): budget per piece
		return input(
			argvs.data.map((argv) => shellCommand(argv)).join(" && "),
			INPUT_TEXT_BASE_MS + INPUT_TEXT_PIECE_MS * argvs.data.length
		);
	};

	const key: Driver["key"] = async (name: KeyName, modifiers: readonly Modifier[] = []) => {
		const code = keyNameKeycode(name);
		if (modifiers.length === 0) return (await uiad?.key(code)) ?? input(shellCommand(keyeventArgv(code)));
		const res = await session.run(shellCommand(keycombinationArgv([...modifiers.map(modifierKeycode), code])));
		if (!res.success) return res;
		return res.data.exitCode === 0
			? unit
			: driverErr("E_UNSUPPORTED", "key modifiers need Android 13+ (`input keycombination`)");
	};

	/** See `RepeatingKeys`: N presses in one round trip (`input keyevent 67 67 67 …`). */
	const pressKeyRepeat: RepeatingKeys["pressKeyRepeat"] = async (name, times) => {
		const argvs = keyRepeatArgvs(keyNameKeycode(name), times);
		if (argvs.length === 0) return unit;
		const fast = await uiad?.key(keyNameKeycode(name), Math.floor(times));
		if (fast !== undefined) return fast;
		return input(
			argvs.map((argv) => shellCommand(argv)).join(" && "),
			INPUT_TEXT_BASE_MS + INPUT_TEXT_PIECE_MS * argvs.length
		);
	};

	/**
	 * See `SelectsAll`: the server selects the focused field's text whole; without it, Ctrl+A on the Androids that
	 * have `input keycombination`. A refusal here is not an error for the caller, which presses Backspace per character.
	 */
	const selectAll: SelectsAll["selectAll"] = async () => {
		const fast = await uiad?.selectAll();
		if (fast !== undefined) return fast;
		if (sdk === undefined || sdk < SELECT_ALL_MIN_SDK) {
			return driverErr(
				"E_UNSUPPORTED",
				"select-all needs the warden-uiad server or Android 13+ (`input keycombination`)"
			);
		}
		return input(shellCommand(selectAllArgv()));
	};

	/**
	 * See `SetsText`: the server replaces the focused field's text (`ACTION_SET_TEXT`, the action its `typeText` inserts
	 * with). There is no shell fallback: a refusal or a server that is off is `E_UNSUPPORTED`, and the caller types.
	 */
	const setText: SetsText["setText"] = async (text) =>
		(await uiad?.setText(text)) ?? driverErr("E_UNSUPPORTED", "setText needs the warden-uiad server");

	/**
	 * See `LiveTouch`: one MotionEvent per call through the server (points are pixels, like `tap`). `input` cannot hold
	 * a finger down between commands, so there is no shell fallback: a server that is off is `E_UNSUPPORTED`.
	 */
	const noLiveTouch = () => driverErr("E_UNSUPPORTED", "live touch needs the warden-uiad server");
	const liveTouch: LiveTouch = {
		touchDown: async (point, pointer) => (await uiad?.touch("down", point, pointer)) ?? noLiveTouch(),
		touchMove: async (point, pointer) => (await uiad?.touch("move", point, pointer)) ?? noLiveTouch(),
		touchUp: async (point, pointer) => (await uiad?.touch("up", point, pointer)) ?? noLiveTouch(),
		touchCancel: async () => (await uiad?.touch("cancel")) ?? noLiveTouch(),
	};

	/** See `ReadsA11yEvents`: the server's ring of announcements and live-region changes; there is no way without it. */
	const a11yEvents: ReadsA11yEvents["a11yEvents"] = async (since) =>
		(await uiad?.a11yEvents(since)) ?? driverErr("E_UNSUPPORTED", "announcements need the warden-uiad server");

	/**
	 * Hold-then-move on sdk 26+ (`input motionevent` DOWN, interpolated MOVEs, UP, one shell line); older images
	 * and an unreadable sdk fall back to a long `input swipe` (no hold).
	 */
	const drag: Driver["drag"] = async (from, to, opts) => {
		const timing = {
			pressMs: opts?.pressMs ?? DRAG_PRESS_MS,
			durationMs: opts?.durationMs ?? DRAG_MOVE_MS,
			releaseMs: opts?.releaseMs ?? 0,
		};
		const fast = await uiad?.drag(from, to, timing);
		if (fast !== undefined) return fast;
		if (sdk === undefined || sdk < MOTIONEVENT_MIN_SDK) {
			return input(shellCommand(swipeArgv(from, to, timing.pressMs + timing.durationMs + timing.releaseMs)));
		}
		const total = timing.pressMs + timing.durationMs + timing.releaseMs;
		return input(
			dragMotionCommand(from, to, timing),
			INPUT_TEXT_BASE_MS + total + (DRAG_STEPS + 2) * DRAG_PROCESS_BUDGET_MS
		);
	};

	/**
	 * Replays a plan. With the server: one multi-pointer MotionEvent stream. Without it (or when it refuses): one
	 * finger as a downsampled `input motionevent` line on sdk 26+; two fingers cannot be injected by `input`.
	 */
	const runGesture = async (plan: GesturePlan): DriverResult<void> => {
		const fast = await uiad?.gesture(plan);
		if (fast !== undefined) return fast;
		if (plan.paths.length > 1) {
			return driverErr(
				"E_UNSUPPORTED",
				"two-finger gestures need the warden-uiad server (API 26+, WARDEN_ANDROID_UIAD not 0)"
			);
		}
		if (sdk === undefined || sdk < MOTIONEVENT_MIN_SDK) {
			return driverErr("E_UNSUPPORTED", "gestures need Android 8+ (`input motionevent`) or the warden-uiad server");
		}
		return input(
			gestureMotionCommand(plan),
			INPUT_TEXT_BASE_MS + plan.totalMs + (GESTURE_LINE_MAX_MOVES + 2) * DRAG_PROCESS_BUDGET_MS
		);
	};

	/** pointers `gesture` takes: 2 with the server, 1 where `input motionevent` exists (sdk is known at open), else 0 */
	const maxPointers = (): 0 | 1 | 2 => {
		if (uiad?.enabled()) return 2;
		return sdk !== undefined && sdk >= MOTIONEVENT_MIN_SDK ? 1 : 0;
	};
	const radius = DEFAULT_RADIUS * baseScreen.scale;
	const pinch: Driver["pinch"] = async (center, scale, opts) => {
		const plan = pinchPlan(center, scale, opts, radius);
		return plan.success ? runGesture(plan.data) : plan;
	};
	const rotate: Driver["rotate"] = async (center, degrees, opts) => {
		const plan = rotatePlan(center, degrees, opts, radius);
		return plan.success ? runGesture(plan.data) : plan;
	};
	const gesture: Driver["gesture"] = async (paths, opts) => {
		const plan = planGesture(paths, opts, maxPointers());
		return plan.success ? runGesture(plan.data) : plan;
	};

	const pressButton: Driver["pressButton"] = async (button: HardwareButton) => {
		const code = buttonKeycode(button);
		if (code === undefined) return driverErr("E_UNSUPPORTED", `Android has no ${button} button`);
		return (await uiad?.key(code)) ?? input(shellCommand(keyeventArgv(code)));
	};

	const screenshot: Driver["screenshot"] = async (opts) => {
		const res = await execBinary(screencapArgv(adb, serial), { timeoutMs: SCREENSHOT_TIMEOUT_MS });
		if (res.exitCode !== 0 || !PNG_MAGIC.every((b, i) => res.stdout[i] === b)) {
			return driverErr("E_IO", `screencap on ${serial} gave no PNG (exit ${res.exitCode}, ${res.stdout.length} bytes)`);
		}
		if (!opts?.path) return { success: true, data: { png: res.stdout } };
		try {
			await mkdir(dirname(opts.path), { recursive: true });
			await writeFile(opts.path, res.stdout);
		} catch (error) {
			return driverErr("E_IO", `cannot write ${opts.path}: ${error instanceof Error ? error.message : String(error)}`);
		}
		return { success: true, data: { path: opts.path } };
	};

	const setOrientation = async (set: Orientation): DriverResult<Orientation> => {
		const saved = await facts.settings?.beforeRotate();
		if (saved && !saved.success) return saved;
		for (const argv of rotationArgvs(orientationToRotation(set))) {
			const res = await input(shellCommand(argv));
			if (!res.success) return res;
		}
		return { success: true, data: set };
	};

	const orientation: Driver["orientation"] = async (set?: Orientation) => {
		if (set) return setOrientation(set);
		const res = await session.run(shellCommand(userRotationArgv()));
		if (!res.success) return res;
		const n = Number.parseInt(res.data.stdout.trim(), 10);
		return { success: true, data: rotationToOrientation(Number.isNaN(n) ? 0 : n) };
	};

	/**
	 * `uiautomator dump` waits for a second without accessibility events before it reads, so one dump is already
	 * "quiet for 1 s": that is the whole settle for any `quietMs` it covers (the default 250 ms among them), instead of
	 * two or more dumps compared by hash (3.8 s). A longer `quietMs` still compares successive snapshots. A failed dump,
	 * or one that took so long it gave up waiting for idle, is not quiet. `timeoutMs` bounds only that comparison.
	 * With the server on, none of this runs unless the server could not do the settle: it waits for the accessibility
	 * events to stop by itself, for any `quietMs`. (The single dump is the dump's idle wait, which a server snapshot
	 * does not have, so it is always a real dump here.)
	 */
	const settle = async (opts?: { quietMs?: number; timeoutMs?: number }): DriverResult<SettleDetail> => {
		const quietMs = opts?.quietMs ?? DEFAULT_SETTLE_QUIET_MS;
		const timeoutMs = opts?.timeoutMs ?? DEFAULT_SETTLE_TIMEOUT_MS;
		const fast = await uiad?.settle({ quietMs, timeoutMs });
		if (fast !== undefined) return fast;
		if (quietMs <= DUMP_IDLE_MS) {
			const start = clock.now();
			const taken = await dumpSnapshot();
			const waitedMs = clock.now() - start;
			noteSpanDetail("via", "snapshot");
			return {
				success: true,
				data: { quiet: taken.success && waitedMs < DUMP_IDLE_TIMEOUT_MS, waitedMs, via: "snapshot" },
			};
		}
		const poll = async (): Promise<string> => {
			const taken = await takeSnapshot();
			if (!taken.success) return "unavailable";
			// snapshotHash ignores `text`; on Android static text lives there, so fold it into `value`
			return snapshotHash({ flat: taken.data.flat.map((e) => ({ ...e, value: e.value ?? e.text })) });
		};
		const outcome = await settleByHash(poll, {
			quietMs,
			timeoutMs,
			now: clock.now,
			sleep: clock.sleep,
		});
		noteSpanDetail("via", "hash");
		return { success: true, data: { ...outcome, via: "hash" } };
	};

	const alert: Driver["alert"] = async (): DriverResult<AlertInfo | null> => {
		const taken = await takeSnapshot();
		return taken.success ? { success: true, data: detectAlert(taken.data.flat) } : taken;
	};

	const appearance: Driver["appearance"] = async (set) => {
		if (set) {
			const saved = await facts.settings?.beforeAppearance();
			if (saved && !saved.success) return saved;
			const res = await runChecked(session, shellCommand(uimodeSetArgv(set === "dark")), "E_UNSUPPORTED");
			return res.success ? { success: true, data: set } : res;
		}
		const res = await runChecked(session, shellCommand(uimodeGetArgv()), "E_UNSUPPORTED");
		if (!res.success) return res;
		return { success: true, data: /Night mode:\s*yes/i.test(res.data) ? "dark" : "light" };
	};

	const { network: applyNetwork, networkFaults } = createAndroidNetwork({
		session,
		exec,
		adb,
		serial,
		clock,
		...(options.networkProxy ? { proxy: options.networkProxy } : {}),
	});
	let flapper: Scheduler | undefined;
	const stopFlap = async (): Promise<void> => {
		const running = flapper;
		flapper = undefined;
		running?.stop();
		await running?.done;
	};
	/**
	 * Any network op ends a running flap first (which puts its base back). `flap` itself applies the base, then
	 * the scheduler alternates it with offline in this process until the next network op or `close()`.
	 */
	const network: Driver["network"] = async (op, opts) => {
		await stopFlap();
		if (op.kind !== "flap") return applyNetwork(op, opts);
		const base = op.base ?? { kind: "online" };
		if (base.kind === "flap") return driverErr("E_BAD_REQUEST", "flap base cannot itself be a flap");
		if (!(op.upMs > 0 && op.downMs > 0)) return driverErr("E_BAD_REQUEST", "flap needs upMs and downMs above 0");
		const applied = await applyNetwork(base, opts);
		if (!applied.success) return applied;
		const running = startFlap(
			{ network: (condition) => applyNetwork(condition, opts) },
			{ ...op, base, applyInitial: false },
			{
				...(options.tickerClock ?? realTickerClock),
				...(options.conditionSink ? { sink: options.conditionSink } : {}),
			}
		);
		flapper = running;
		void running.done.then((outcome) => {
			if (outcome.stopped === "failed") log?.(`network flap stopped: ${outcome.error}`);
		});
		return { success: true, data: { ...applied.data, condition: op } };
	};
	const {
		talkback,
		keyboardMode: _mode,
		keyboardVisible: _visible,
		...settings
	} = createAndroidSettings({
		session,
		serial,
		...(options.appPackage ? { appPackage: options.appPackage } : {}),
		transitionOriginal: () => facts.animations.transitionOriginal(),
		uiadAvailable: () => uiad?.enabled() === true,
	});
	const screenReader = createScreenReaderOps({ uiad, talkback, session, clock, tap });
	const clockOp: Driver["clock"] = async (op) => {
		const applied = await applyAndroidClock({ session, exec, adb, serial }, op);
		if (applied.success) options.clockRecorder?.(op);
		return applied;
	};
	let ticker: RouteTicker | undefined;
	const stopTicker = async (): Promise<void> => {
		const running = ticker;
		ticker = undefined;
		running?.stop();
		await running?.done;
	};
	const geoFix = async (point: LatLon, altM?: number): DriverResult<void> => {
		const res = await exec(geoFixArgv(adb, serial, point, altM), { timeoutMs: GEO_FIX_MS });
		const failure = geoFixFailure(res);
		return failure === undefined ? unit : driverErr("E_IO", failure);
	};

	/**
	 * `adb emu geo fix` (emulators only; the console takes longitude first). A route is played by a ticker in
	 * this process until the next location op or `close()`; a detached ticker for `warden ui` is
	 * `conditions/route-ticker.main.ts`. The emulator has no way to un-set a fix, so `clear` stops the ticker and
	 * the last fix stays.
	 */
	const location: Driver["location"] = async (op) => {
		if (!serial.startsWith("emulator-")) {
			return driverErr("E_UNSUPPORTED", `location needs an emulator; ${serial} has no emulator console`);
		}
		await stopTicker();
		if (op.kind === "clear") return unit;
		if (op.kind === "point") return geoFix(op, op.altM);
		const planned = await planRoute(op, (path) => readFile(path, "utf8"));
		if (!planned.success) return driverErr("E_BAD_REQUEST", planned.error);
		const plan = planned.data;
		const first = plan.points[0] as LatLon;
		const placed = await geoFix(first);
		if (!placed.success || plan.points.length < 2) return placed;
		ticker = startRouteTicker(plan, {
			...(options.tickerClock ?? realTickerClock),
			fix: async (point) => {
				const res = await geoFix(point);
				return res.success ? undefined : res.error.message;
			},
		});
		const running = ticker;
		void running.done.then((outcome) => {
			if (outcome.stopped === "failed") log?.(`location route stopped: ${outcome.error}`);
		});
		return unit;
	};

	const biometrics = biometricsOp(session, options.exec, adb, serial);

	const clipboard: Driver["clipboard"] = async () =>
		driverErr("E_UNSUPPORTED", "Android has no public shell clipboard access; type ASCII with typeText");

	const health: Driver["health"] = async () => {
		const [release, sdk, model] = await Promise.all(
			["ro.build.version.release", "ro.build.version.sdk", "ro.product.model"].map((k) =>
				session.run(shellCommand(getpropArgv(k)))
			)
		);
		const text = (r: typeof release): string => (r?.success ? r.data.stdout.trim() : "");
		const info: HealthInfo = {
			platform: "android",
			id: serial,
			version: `Android ${text(release)} (sdk ${text(sdk)})`,
			transport: "adb",
			screen: baseScreen,
			detail: { model: text(model), dumpRoute: dumper.route() ?? null, uiad: uiad?.status() ?? "off" },
		};
		return { success: true, data: info };
	};

	const app = createAppCommands({
		session,
		exec,
		adb,
		serial,
		...(log ? { log } : {}),
		...(options.appPackage ? { appPackage: options.appPackage } : {}),
		...(facts.physical ? { physical: true, ownedPackages: options.ownedPackages ?? [] } : {}),
	});
	const passkeys = createAndroidPasskeys({
		serial,
		wardenHome: options.wardenHome ?? wardenHome(process.env),
		sdk: async () => sdk,
		shell: async (argv) => {
			const done = await session.run(shellCommand(argv));
			return done.success
				? { ok: done.data.exitCode === 0, stdout: done.data.stdout }
				: { ok: false, stdout: done.error.message };
		},
		install: app.install,
	});
	if (!facts.physical) passkeyKit = passkeys;

	return {
		platform: "android",
		id: serial,
		get capabilities(): DriverCapabilities {
			return capabilitiesOf(uiad?.enabled() === true, maxPointers());
		},
		health,
		snapshot,
		elementAtPoint,
		tap,
		longPress: async (point, opts) =>
			(await uiad?.longPress(point, opts?.durationMs)) ?? input(shellCommand(longPressArgv(point, opts?.durationMs))),
		swipe: async (from, to, opts) =>
			(await uiad?.swipe(from, to, opts?.durationMs)) ?? input(shellCommand(swipeArgv(from, to, opts?.durationMs))),
		drag,
		pinch,
		rotate,
		gesture,
		typeText,
		key,
		pressKeyRepeat,
		...(uiad !== undefined || (sdk !== undefined && sdk >= SELECT_ALL_MIN_SDK) ? { selectAll } : {}),
		...(uiad !== undefined
			? {
					setText,
					a11yEvents,
					...screenReader,
					...liveTouch,
					auditNatively: (opts?: NativeAuditOptions) =>
						atfAudit({ run: (o) => uiad.audit(o) }, opts?.contrast === undefined ? {} : { contrast: opts.contrast }),
				}
			: {}),
		pressButton,
		screenshot,
		orientation,
		settle,
		alert,
		alertIn: (snapshot) => detectAlert(snapshot.flat),
		appearance,
		clipboard,
		network,
		networkFaults,
		location,
		clock: clockOp,
		...settings,
		camera: createAndroidCamera({
			serial,
			wardenHome: options.wardenHome ?? wardenHome(process.env),
			exec,
			...(options.cameraHost ?? createAndroidCameraHost({ serial, exec })),
		}),
		passkeys: passkeys.op,
		...(facts.physical ? physicalConditionOps(`physical Android device ${serial}`) : {}),
		keyboardState: settings.keyboardState,
		async dismissKeyboard() {
			const pressed = await pressButton("back");
			return pressed.success ? { success: true, data: { via: "back" } } : pressed;
		},
		biometrics,
		app,
		close: async () => {
			await stopFlap();
			await stopTicker();
			// TalkBack is the one thing a closing driver must not leave on: the device outlives it
			await talkback.disable();
			await uiad?.stop();
			await facts.animations.restore();
			await facts.settings?.restore();
			await Promise.all(saving.splice(0));
			await session.close();
		},
	};
}
