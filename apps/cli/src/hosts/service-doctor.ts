import { existsSync, statSync } from "node:fs";
import type { ExecResult } from "@delacour/warden-core/exec";
import type { CommandContext } from "../context";
import { emitDoctor, type HostCheck, hostRow, hostWarning as warning, whileChecking } from "../doctor-report";
import { currentBuild } from "../update/build-info";
import type { DirectState } from "./direct-listen";
import type { EnrollDeps } from "./enroll";
import { readEnrollment } from "./enroll-store";
import { POLICY_META, readDirectState, readPolicy, readStatSent } from "./policy";
import { STAT_INTERVAL_MS, STAT_MISSED_OFFLINE } from "./relay-protocol";
import { describeService, type ServiceState, serviceStatus } from "./service";
import { type TailnetLookup, tailnetIp } from "./tailscale";
import { currentUpdateRecord, policyAutoUpdate, type UpdateRecord, updatesOffHere } from "./update-record";
import { describeUpdates } from "./update-run";

/**
 * `warden host doctor` with no name, on an enrolled runner: the enrollment, the uplink (its last stat) and, on macOS,
 * the LaunchAgent (any failing = exit 1; not installed is only a warning: `enroll --no-service`), plus warnings for what takes a runner offline unseen (the Mac sleeps; no auto-login, so a
 * restart leaves no GUI session for the LaunchAgent) and for Remote Login left on (an enrolled runner needs no
 * inbound ssh). Warnings never fail the doctor.
 */

const failure = (name: string, detail: string, hint?: string): HostCheck => ({
	name,
	ok: false,
	detail,
	...(hint ? { hint } : {}),
});

const NO_SLEEP = "System Settings → Energy → Prevent automatic sleeping (or sudo pmset -a sleep 0)";
const AUTO_LOGIN = "System Settings → Users & Groups → Automatically log in as; FileVault must be off for it";
const REMOTE_LOGIN = "turn it off unless you use it (System Settings → General → Sharing → Remote Login)";
const START_UPLINK = "warden host service start (or warden host uplink, if this runner was enrolled with --no-service)";

/** `pmset -g`: `SleepDisabled 1` or `sleep 0` = stays awake; `sleep N` = sleeps after N idle minutes. */
export function sleepCheck(r: ExecResult): HostCheck {
	if (r.exitCode !== 0) return warning("sleep", "could not read pmset -g: check the Mac never sleeps");
	if (/^\s*SleepDisabled\s+1\s*$/m.test(r.stdout)) return { name: "sleep", ok: true, detail: "sleep disabled" };
	const minutes = /^\s*sleep\s+(\d+)/m.exec(r.stdout)?.[1];
	if (minutes === undefined) return warning("sleep", "could not read the sleep setting from pmset -g");
	if (Number(minutes) === 0) return { name: "sleep", ok: true, detail: "never sleeps" };
	return warning(
		"sleep",
		`the Mac sleeps after ${minutes} min idle and the runner drops offline: ${NO_SLEEP}`,
		NO_SLEEP
	);
}

/** `defaults read /Library/Preferences/com.apple.loginwindow autoLoginUser`: set = on. */
export function autoLoginCheck(r: ExecResult): HostCheck {
	if (r.exitCode === 0 && r.stdout.trim() !== "") return { name: "auto-login", ok: true, detail: "on" };
	return warning(
		"auto-login",
		`off: after a restart the runner stays offline until someone logs in (${AUTO_LOGIN})`,
		AUTO_LOGIN
	);
}

/** `launchctl print-disabled system`: `"com.openssh.sshd" => enabled` = Remote Login on. */
export function remoteLoginCheck(r: ExecResult): HostCheck {
	if (r.exitCode !== 0) return warning("remote-login", "could not read whether Remote Login is on");
	if (/"com\.openssh\.sshd"\s*=>\s*(enabled|false)/.test(r.stdout)) {
		return warning(
			"remote-login",
			`Remote Login (ssh) is on: an enrolled runner needs no inbound ssh, so ${REMOTE_LOGIN}`,
			REMOTE_LOGIN
		);
	}
	return { name: "remote-login", ok: true, detail: "off" };
}

function tokenFileProblem(path: string): HostCheck | undefined {
	if (!existsSync(path)) {
		const hint = "warden host unenroll, then warden host enroll";
		return failure("enrollment", `credential file missing (${path}): ${hint}`, hint);
	}
	const mode = statSync(path).mode & 0o777;
	return mode & 0o077
		? failure(
				"enrollment",
				`credential file ${path} is mode ${mode.toString(8)}, not 600: chmod 600 ${path}`,
				`chmod 600 ${path}`
			)
		: undefined;
}

/** A stat older than this and the relay already shows the runner offline (`STAT_MISSED_OFFLINE` missed stats). */
const STAT_STALE_MS = STAT_MISSED_OFFLINE * STAT_INTERVAL_MS;

/**
 * The uplink, read from when it last sent a `stat` (it stores the time after each one), however it runs: the
 * LaunchAgent, or `warden host uplink` by hand (`enroll --no-service`, any runner off macOS). Stale = fail.
 */
export function uplinkCheck(sentAt: number | undefined, now: number): HostCheck {
	if (sentAt === undefined) {
		return warning("uplink", `no stat sent yet: ${START_UPLINK}`, START_UPLINK);
	}
	const ago = Math.max(0, Math.round((now - sentAt) / 1000));
	if (now - sentAt <= STAT_STALE_MS) return { name: "uplink", ok: true, detail: `last stat sent ${ago}s ago` };
	return failure("uplink", `last stat sent ${ago}s ago, so the runner shows offline: ${START_UPLINK}`, START_UPLINK);
}

/** The tailnet: a problem only for a runner an admin set to Tailscale only, which nothing else can reach. */
export function tailnetCheck(only: boolean, found: TailnetLookup, state: DirectState | undefined): HostCheck {
	const name = "tailnet";
	if (!only) {
		if (found.kind === "up") return { name, ok: true, detail: `Tailscale up (${found.ip}); laptops use the relay` };
		return { name, ok: true, detail: "Tailscale not connected; not needed, laptops use the relay" };
	}
	const failed = (what: string, hint: string): HostCheck => failure(name, `Tailscale only, but ${what}: ${hint}`, hint);
	if (found.kind === "not-installed")
		return failed("the tailscale command was not found", "install Tailscale and log in");
	if (found.kind === "down") return failed("Tailscale is not connected", "open Tailscale (or tailscale up)");
	if (state?.problem === "cannot-listen") {
		return failed(
			`port ${state.port} cannot be used`,
			"free it, or set WARDEN_DIRECT_PORT to another and run warden host service start"
		);
	}
	if (state?.listening !== true) return failed("the uplink is not listening", "warden host service start");
	if (found.kind === "unknown") return warning(name, "Tailscale only; tailscale ip did not answer in time");
	return { name, ok: true, detail: `Tailscale only, listening on ${found.ip}:${state.port}` };
}

/** The runner's own updates. Never a failure: a runner on an older version still works. */
export function updatesCheck(record: UpdateRecord, o: { offHere: boolean; policy: boolean | undefined }): HostCheck {
	const detail = describeUpdates(record, o);
	const stuck = !o.offHere && (record.state === "failed" || record.state === "unsupported");
	return stuck ? warning("updates", detail) : { name: "updates", ok: true, detail };
}

/** The LaunchAgent. Not installed is a supported setup (`enroll --no-service`, the uplink run by hand): a warning. */
function serviceCheck(state: ServiceState): HostCheck {
	if (state.kind === "running") return { name: "service", ok: true, detail: describeService(state) };
	if (state.kind === "not-installed") {
		return warning(
			"service",
			"not installed: fine when you run warden host uplink yourself (enrolled with --no-service); else warden host service start"
		);
	}
	return { name: "service", ok: false, detail: describeService(state) };
}

type Enrollment = ReturnType<typeof readEnrollment>;

/** What keeps the runner reachable, and what takes this Mac offline unseen. */
type LocalChecks = { runner: HostCheck[]; mac: HostCheck[] };

async function localChecks(ctx: CommandContext, enrollment: Enrollment, deps: EnrollDeps): Promise<LocalChecks> {
	const checks: HostCheck[] = [];
	const mac: HostCheck[] = [];
	if (enrollment === undefined) {
		const hint = "warden host enroll (or warden host doctor <name> for an ssh host)";
		checks.push(failure("enrollment", `this Mac is not enrolled: ${hint}`, hint));
	} else {
		const problem = tokenFileProblem(enrollment.tokenFile);
		checks.push(
			problem ?? {
				name: "enrollment",
				ok: true,
				detail: `host ${enrollment.hostId}, org ${enrollment.organizationId}, relay ${enrollment.relayUrl}`,
			}
		);
	}
	if (enrollment !== undefined) {
		const store = ctx.store();
		checks.push(uplinkCheck(readStatSent(store), ctx.now()));
		checks.push(
			tailnetCheck(readPolicy(store).network === "tailnet", await tailnetIp(ctx.exec), readDirectState(store))
		);
		const updates = { offHere: updatesOffHere(store), policy: policyAutoUpdate(store.getMeta(POLICY_META)) };
		checks.push(updatesCheck(currentUpdateRecord(store, currentBuild().version), updates));
	}
	if ((ctx.os ?? process.platform) === "darwin") {
		if (enrollment !== undefined) {
			const state = await serviceStatus({ env: ctx.env, exec: ctx.exec, uid: deps.uid ?? process.getuid?.() ?? 0 });
			checks.push(serviceCheck(state));
		}
		const [pmset, autoLogin, disabled] = await Promise.all([
			ctx.exec(["pmset", "-g"]),
			ctx.exec(["defaults", "read", "/Library/Preferences/com.apple.loginwindow", "autoLoginUser"]),
			ctx.exec(["launchctl", "print-disabled", "system"]),
		]);
		mac.push(sleepCheck(pmset), autoLoginCheck(autoLogin), remoteLoginCheck(disabled));
	}
	return { runner: checks, mac };
}

export async function hostLocalDoctor(
	ctx: CommandContext,
	flags: { json?: true },
	deps: EnrollDeps = {}
): Promise<number> {
	const json = flags.json === true;
	const enrollment = readEnrollment(ctx);
	const { runner, mac } = await whileChecking(ctx, json, "checking this runner…", (c) =>
		localChecks(c, enrollment, deps)
	);
	const checks = [...runner, ...mac];
	const ok = checks.every((c) => c.ok);
	emitDoctor(ctx, {
		json,
		data: { host: enrollment?.hostId ?? null, ok, checks },
		scope: "host doctor",
		subject: enrollment?.hostId ?? "this Mac",
		groups: [
			{ title: "Runner", rows: runner.map(hostRow) },
			{ title: "This Mac", rows: mac.map(hostRow) },
		],
	});
	return ok ? 0 : 1;
}
