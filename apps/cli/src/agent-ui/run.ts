import { checkAppId } from "@delacour/warden-core/builds/app-id";
import type { Driver } from "@delacour/warden-e2e/driver/driver.types";
import type { Result } from "@delacour/warden-types/result";
import type { CommandContext } from "../context";
import { errorMessage } from "../hooks/json";
import { beside, resolveUiDevice, type UiDevice, type UiDeviceFlags } from "./device";
import type { UiDeps } from "./driver";
import { watchInputs } from "./inputs";
import {
	reportError,
	reportOk,
	type UiError,
	type UiExitCode,
	type UiResultOf,
	type UiSuccess,
	uiError,
} from "./output";
import { noteInput } from "./state";
import { DEFAULT_UI_TIMEOUT_MS } from "./ui-options";

/** Subcommands that only read: a device a live warden process holds is reported on, not refused. */
const READ_ONLY: ReadonlySet<string> = new Set([
	"status",
	"net status",
	"location status",
	"clock status",
	"permission status",
	"timezone status",
	"locale status",
	"a11y status",
	"a11y audit",
	"a11y order",
	"a11y speak",
	"a11y announcements",
	"a11y spoken",
	"a11y focus status",
	"battery status",
	"keyboard status",
	"camera status",
	"passkey status",
	"passkey list",
]);

/** Values `withUiOptions` parses to. */
export type UiOptionValues = UiDeviceFlags & { timeout?: string; record: boolean; json?: true };

/** What a subcommand's work function gets besides the device. */
export type UiRunEnv = {
	timeoutMs: number;
	record: boolean;
	deps: UiDeps;
	/** the device's driver, opened on first use (so `status` never needs an engine) and closed when the command ends */
	driver: () => Promise<Result<Driver, UiError>>;
};

function parseTimeout(raw: string | undefined): Result<number, UiError> {
	if (raw === undefined) return { success: true, data: DEFAULT_UI_TIMEOUT_MS };
	if (!/^\d+$/.test(raw) || Number(raw) < 1) {
		return { success: false, error: uiError("usage", `--timeout must be a positive integer (ms), got "${raw}"`) };
	}
	return { success: true, data: Number(raw) };
}

/** Count an input for the ref check (`target.ts`); best effort: a busy store must not fail the tap itself. */
function countInput(ctx: CommandContext, udid: string): void {
	try {
		noteInput(ctx, udid);
	} catch {
		// best effort
	}
}

/** For a host's device: why `command` cannot run on it, and how its failures read. */
async function hostRefusals(
	device: UiDevice,
	command: string
): Promise<{ refused?: UiError; explain: (error: UiError) => UiError }> {
	const resource = device.lease.resource;
	if (resource.kind !== "host-device") return { explain: (error) => error };
	const { hostTooOld, hostVerbError } = await import("../hosts/driver");
	const refused = hostVerbError(command);
	return { ...(refused ? { refused } : {}), explain: (error) => hostTooOld(resource.host, command, error) };
}

/**
 * The shared frame of a `warden ui` subcommand: validate globals, resolve + lease-check the device, run
 * `work`, print the result as text or the `--json` envelope, return the exit code. Any throw becomes a
 * `failed` error (exit 1) so `--json` always gets one document.
 */
export async function runUi<C extends string>(
	ctx: CommandContext,
	deps: UiDeps,
	command: C,
	opts: UiOptionValues & { app?: string | boolean },
	work: (device: UiDevice, env: UiRunEnv) => Promise<Result<UiSuccess<UiResultOf<C>>, UiError>>
): Promise<UiExitCode> {
	const report = { command, json: opts.json === true, startedAt: ctx.now() };
	try {
		const timeout = parseTimeout(opts.timeout);
		if (!timeout.success) return reportError(ctx, report, timeout.error);
		// `status` opens no driver: it reports a busy device instead of refusing
		const exclusive = opts.force !== true && !READ_ONLY.has(command);
		const device = await resolveUiDevice(ctx, opts, {
			exclusive,
			borrow: opts.force === true,
			...(deps.pidAlive ? { pidAlive: deps.pidAlive } : {}),
		});
		if (!device.success) return reportError(ctx, report, device.error);
		deps.onDevice?.(device.data);
		const onHost = await hostRefusals(device.data, command);
		if (onHost.refused) return reportError(ctx, report, onHost.refused);
		const info = { udid: device.data.udid, platform: device.data.platform, name: device.data.name };
		// a subcommand's `--app <id>` names an app on this device: checked once here, for every subcommand
		const app = typeof opts.app === "string" ? checkAppId(opts.app, device.data.platform, "--app") : undefined;
		if (app && !app.success) return reportError(ctx, report, uiError("usage", app.error), info);
		let opened: Promise<Result<Driver, UiError>> | undefined;
		const udid = device.data.udid;
		const driver = () => {
			opened ??= deps
				.driver(ctx, device.data)
				.then((made) =>
					made.success ? { success: true, data: watchInputs(made.data, () => countInput(ctx, udid)) } : made
				);
			return opened;
		};
		try {
			const done = await work(device.data, { timeoutMs: timeout.data, record: opts.record, deps, driver });
			if (!done.success) return reportError(ctx, report, onHost.explain(done.error), info);
			const attachedTo = beside(device.data) ? device.data.lease.id : undefined;
			return reportOk(ctx, report, attachedTo === undefined ? done.data : { ...done.data, attachedTo });
		} finally {
			const used = opened === undefined ? undefined : await opened;
			if (used?.success) await used.data.close().catch(() => undefined);
		}
	} catch (error) {
		ctx.failure?.classify?.("failed", error);
		return reportError(ctx, report, uiError("failed", errorMessage(error)));
	}
}
