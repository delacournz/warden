import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { dedupeAlertButtons } from "@delacour/warden-e2e/alert-buttons";
import { createDevice, type Device } from "@delacour/warden-e2e/device";
import type { BiometricOp, BiometricState, Driver, Orientation } from "@delacour/warden-e2e/driver/driver.types";
import { driverErr } from "@delacour/warden-e2e/driver/errors";
import type { E2eEnv } from "@delacour/warden-e2e/env";
import { ok, type Result } from "@delacour/warden-types/result";
import type { CommandContext } from "../context";
import { type ActionOptionValues, finishAction, fromE2eError, parseSettle } from "./act";
import { physicalDevice, type UiDevice } from "./device";
import { fromDriver, type UiDeps } from "./driver";
import { type UiError, type UiSuccess, uiError } from "./output";
import { uiDir } from "./paths";
import { runUi, type UiRunEnv } from "./run";
import { readState } from "./state";

/** `createDevice` over a `warden ui` driver: alerts, `openLink`, home/back, driven by the command's clock. */
export function deviceFacade(
	ctx: CommandContext,
	deps: UiDeps,
	device: UiDevice,
	driver: Driver,
	timeoutMs: number
): Device {
	const state = readState(ctx, device.udid);
	const out = join(uiDir(ctx, device.udid), "e2e");
	const env: E2eEnv = {
		udid: device.udid,
		platform: device.platform,
		bundleId: state.app ?? "",
		...(state.metroUrl !== undefined ? { metroUrl: state.metroUrl } : {}),
		launchArgs: [],
		out,
		timeoutMs,
		actionTimeoutMs: timeoutMs,
		assertionTimeoutMs: timeoutMs,
		logTimestamps: false,
	};
	return createDevice({ session: { out }, driver, env, clock: { now: ctx.now, sleep: deps.sleep } });
}

/** Run `work`, turning an `E2eError` thrown by the `createDevice` facade into a `warden ui` error. */
export async function viaFacade<T>(work: () => Promise<T>): Promise<Result<T, UiError>> {
	try {
		return ok(await work());
	} catch (error) {
		const mapped = fromE2eError(error);
		if (mapped) return { success: false, error: mapped };
		throw error;
	}
}

const ORIENTATIONS: Record<string, Orientation> = {
	portrait: "portrait",
	portraitupsidedown: "portraitUpsideDown",
	landscapeleft: "landscapeLeft",
	landscaperight: "landscapeRight",
};

/** `landscape-left`, `landscapeLeft`, `LANDSCAPE_LEFT` → `landscapeLeft`. */
export function parseOrientation(raw: string): Result<Orientation, UiError> {
	const found = ORIENTATIONS[raw.toLowerCase().replace(/[-_\s]/g, "")];
	if (found) return ok(found);
	return {
		success: false,
		error: uiError("usage", `unknown orientation "${raw}"`, {
			hint: "portrait, portrait-upside-down, landscape-left or landscape-right",
		}),
	};
}

function nameOf(button: { label?: string; text?: string; value?: string }): string {
	return button.label ?? button.text ?? button.value ?? "?";
}

type AlertAction = "accept" | "dismiss" | "get";

/** Whether `what` is one of the alert subcommands. */
function isAlertAction(what: string): what is AlertAction {
	return what === "accept" || what === "dismiss" || what === "get";
}

/** The human text of `alert get`: the title and message, then one line per button. */
function alertText(alert: { title: string | null; message: string | null } | null, buttons: string[]): string {
	if (alert === null) return "no alert showing";
	return [
		`alert${alert.title ? ` ${JSON.stringify(alert.title)}` : ""}${alert.message ? ` — ${alert.message}` : ""}`,
		...buttons.map((name) => `  [${name}]`),
	].join("\n");
}

/** `alert get`: read the alert on top without touching it. */
async function readAlert(device: UiDevice, driver: Driver): Promise<Result<UiSuccess, UiError>> {
	const info = fromDriver(await driver.alert());
	if (!info.success) return info;
	const buttons = dedupeAlertButtons(info.data?.buttons ?? []).map(nameOf);
	const alert = info.data ? { title: info.data.title ?? null, message: info.data.message ?? null, buttons } : null;
	return ok({
		device: { udid: device.udid, platform: device.platform, name: device.name },
		result: { action: "alert", present: alert !== null, alert, buttons },
		text: alertText(alert, buttons),
	});
}

/** `alert accept|dismiss`: answer the alert on top; `no_alert` when none is showing. */
async function answerAlert(
	ctx: CommandContext,
	deps: UiDeps,
	device: UiDevice,
	env: UiRunEnv,
	driver: Driver,
	settleBudget: number | undefined,
	what: "accept" | "dismiss"
): Promise<Result<UiSuccess, UiError>> {
	const facade = deviceFacade(ctx, deps, device, driver, env.timeoutMs);
	const handled = await viaFacade(() => facade.alert(what));
	if (!handled.success) return handled;
	if (!handled.data) {
		return {
			success: false,
			error: uiError("no_alert", `no alert is showing to ${what}`, {
				hint: "`warden ui alert get` reads it (an empty buttons list means none)",
			}),
		};
	}
	return finishAction(ctx, deps, env, device, driver, settleBudget, {
		action: "alert",
		text: what === "accept" ? "accepted the alert" : "dismissed the alert",
		args: { choice: what },
		extra: { choice: what },
	});
}

/** `warden ui alert accept|dismiss|get`: answer the system alert / sheet on top, or read it. */
export function uiAlert(ctx: CommandContext, deps: UiDeps, what: string, opts: ActionOptionValues): Promise<number> {
	return runUi(ctx, deps, "alert", opts, async (device, env) => {
		const settle = parseSettle(opts.settle);
		if (!settle.success) return settle;
		if (!isAlertAction(what)) {
			return {
				success: false,
				error: uiError("usage", `unknown alert action "${what}"`, { hint: "accept, dismiss or get" }),
			};
		}
		const driver = await env.driver();
		if (!driver.success) return driver;
		if (what === "get") return readAlert(device, driver.data);
		return answerAlert(ctx, deps, device, env, driver.data, settle.data, what);
	});
}

/** `warden ui home` / `warden ui back` (Android only). */
export function uiHardware(
	ctx: CommandContext,
	deps: UiDeps,
	button: "home" | "back",
	opts: ActionOptionValues
): Promise<number> {
	return runUi(ctx, deps, button, opts, async (device, env) => {
		const settle = parseSettle(opts.settle);
		if (!settle.success) return settle;
		const driver = await env.driver();
		if (!driver.success) return driver;
		const facade = deviceFacade(ctx, deps, device, driver.data, env.timeoutMs);
		const pressed = await viaFacade(() => (button === "home" ? facade.home() : facade.back()));
		if (!pressed.success) return pressed;
		return finishAction(ctx, deps, env, device, driver.data, settle.data, {
			action: button,
			text: `pressed ${button}`,
		});
	});
}

/** `warden ui screen rotate [orientation]`: set the orientation, or read it. */
export function uiRotate(
	ctx: CommandContext,
	deps: UiDeps,
	raw: string | undefined,
	opts: ActionOptionValues
): Promise<number> {
	return runUi(ctx, deps, "screen rotate", opts, async (device, env) => {
		const settle = parseSettle(opts.settle);
		if (!settle.success) return settle;
		const wanted = raw === undefined ? undefined : parseOrientation(raw);
		if (wanted && !wanted.success) return wanted;
		const driver = await env.driver();
		if (!driver.success) return driver;
		const now = fromDriver(await driver.data.orientation(wanted?.data));
		if (!now.success) return now;
		return finishAction(ctx, deps, env, device, driver.data, settle.data, {
			action: "screen-rotate",
			text: wanted ? `orientation ${now.data}` : `orientation is ${now.data}`,
			...(wanted ? { args: { orientation: now.data } } : {}),
			extra: { orientation: now.data },
		});
	});
}

/** `warden ui screen appearance [light|dark]`: set the appearance, or read it. */
export function uiAppearance(
	ctx: CommandContext,
	deps: UiDeps,
	raw: string | undefined,
	opts: ActionOptionValues
): Promise<number> {
	return runUi(ctx, deps, "screen appearance", opts, async (device, env) => {
		const settle = parseSettle(opts.settle);
		if (!settle.success) return settle;
		if (raw !== undefined && raw !== "light" && raw !== "dark") {
			return {
				success: false,
				error: uiError("usage", `unknown appearance "${raw}"`, { hint: "light or dark" }),
			};
		}
		const driver = await env.driver();
		if (!driver.success) return driver;
		const now =
			raw === undefined
				? fromDriver(await driver.data.appearance())
				: await (await import("./settings")).appearanceApply(ctx, device, driver.data, raw);
		if (!now.success) return now;
		return finishAction(ctx, deps, env, device, driver.data, settle.data, {
			action: "screen-appearance",
			text: raw === undefined ? `appearance is ${now.data}` : `appearance ${now.data}`,
			...(raw === undefined ? {} : { args: { mode: now.data } }),
			extra: { appearance: now.data },
		});
	});
}

const BIOMETRIC_OPS: readonly BiometricOp[] = ["status", "enroll", "unenroll", "reenroll", "match", "fail"];

/** The error a physical device gets for any biometrics op: a real sensor is never enrolled or matched. */
function biometricsPhysicalError(device: UiDevice) {
	const what = device.platform === "ios" ? "a physical iPhone" : "a physical Android device";
	return driverErr(
		"E_UNSUPPORTED",
		`biometrics is not available on ${what}: a real Face ID / fingerprint sensor is never enrolled or matched; use a simulator or emulator`
	);
}

/** The one-line result of a biometrics op (`status` has no `op:` prefix; a re-enroll names the shim's new generation). */
function biometricsText(op: BiometricOp, state: BiometricState): string {
	const enrollment = `${state.modality} ${state.enrolled ? "enrolled" : "not enrolled"}`;
	const generation = state.generation === undefined ? "" : ` (Keychain ACL generation ${state.generation})`;
	return op === "status" ? enrollment : `${op}: ${enrollment}${generation}`;
}

/** `warden ui biometrics [status|enroll|unenroll|reenroll|match|fail]`: simulated Face ID / Touch ID / fingerprint; no op reads the state. */
export function uiBiometrics(
	ctx: CommandContext,
	deps: UiDeps,
	raw: string | undefined,
	opts: ActionOptionValues
): Promise<number> {
	return runUi(ctx, deps, "biometrics", opts, async (device, env) => {
		const settle = parseSettle(opts.settle);
		if (!settle.success) return settle;
		const op = BIOMETRIC_OPS.find((candidate) => candidate === (raw ?? "status"));
		if (op === undefined) {
			return {
				success: false,
				error: uiError("usage", `unknown biometrics op "${raw}"`, { hint: BIOMETRIC_OPS.join(" | ") }),
			};
		}
		if (physicalDevice(device)) return fromDriver(biometricsPhysicalError(device));
		const driver = await env.driver();
		if (!driver.success) return driver;
		const state = fromDriver(await driver.data.biometrics(op));
		if (!state.success) return state;
		return finishAction(ctx, deps, env, device, driver.data, settle.data, {
			action: "biometrics",
			text: biometricsText(op, state.data),
			...(op === "status" ? {} : { args: { op } }),
			extra: { biometrics: state.data },
		});
	});
}

/** The next free `NNN.png` in `<uiDir>/shots`. */
export function nextShotPath(ctx: CommandContext, udid: string): string {
	const dir = join(uiDir(ctx, udid), "shots");
	mkdirSync(dir, { recursive: true });
	let highest = 0;
	for (const file of readdirSync(dir)) {
		const n = /^(\d{3,})\.png$/.exec(file)?.[1];
		if (n !== undefined) highest = Math.max(highest, Number(n));
	}
	return join(dir, `${String(highest + 1).padStart(3, "0")}.png`);
}

/** `warden ui screen screenshot [path]`: a PNG of the screen; default `$WARDEN_HOME/ui/<udid>/shots/NNN.png`. */
export function uiScreenshot(
	ctx: CommandContext,
	deps: UiDeps,
	pathArg: string | undefined,
	opts: ActionOptionValues
): Promise<number> {
	return runUi(ctx, deps, "screen screenshot", opts, async (device, env) => {
		const settle = parseSettle(opts.settle);
		if (!settle.success) return settle;
		const path = pathArg === undefined ? nextShotPath(ctx, device.udid) : resolve(ctx.cwd, pathArg);
		const driver = await env.driver();
		if (!driver.success) return driver;
		mkdirSync(join(path, ".."), { recursive: true });
		const shot = fromDriver(await driver.data.screenshot({ path }));
		if (!shot.success) return shot;
		if (shot.data.png !== undefined && shot.data.png.length > 0 && !existsSync(path)) {
			writeFileSync(path, shot.data.png);
		}
		const written = shot.data.path ?? path;
		return finishAction(ctx, deps, env, device, driver.data, settle.data, {
			action: "screen-screenshot",
			text: written,
			extra: { path: written },
		});
	});
}
