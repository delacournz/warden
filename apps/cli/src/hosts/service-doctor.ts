import { existsSync, statSync } from "node:fs";
import type { ExecResult } from "@delacour/warden-core/exec";
import { wardenHome } from "@delacour/warden-core/store";
import { type HelperDeps, realHelperDeps } from "../commands/doctor-helper";
import type { CommandContext } from "../context";
import { emit } from "../output";
import { streamReport } from "../stream/report";
import type { EnrollDeps } from "./enroll";
import { readEnrollment } from "./enroll-store";
import { type KvmState, kvmReport, kvmState } from "./kvm";
import { readStatSent } from "./policy";
import { STAT_INTERVAL_MS, STAT_MISSED_OFFLINE } from "./relay-protocol";
import { describeService, type ServiceState, serviceStatus } from "./service";

/**
 * `warden host doctor` with no name, on an enrolled runner: the enrollment, the uplink (its last stat), on Linux KVM
 * (missing = exit 1: no emulator runs without it) and, on macOS,
 * the LaunchAgent (any failing = exit 1; not installed is only a warning: `enroll --no-service`), plus warnings for what takes a runner offline unseen (the Mac sleeps; no auto-login, so a
 * restart leaves no GUI session for the LaunchAgent) and for Remote Login left on (an enrolled runner needs no
 * inbound ssh). Warnings never fail the doctor, and neither do the live video rows: screenshots work without video.
 */

/** What the local doctor reaches beyond the service; tests inject the KVM probe and the live video lookup. */
export type LocalDoctorDeps = EnrollDeps & { kvm?: () => KvmState; stream?: () => HelperDeps };

/** `warning`: passed, but worth a look. */
export type DoctorCheck = { name: string; ok: boolean; detail: string; warning?: true };

const warning = (name: string, detail: string): DoctorCheck => ({ name, ok: true, warning: true, detail });

/** `pmset -g`: `SleepDisabled 1` or `sleep 0` = stays awake; `sleep N` = sleeps after N idle minutes. */
export function sleepCheck(r: ExecResult): DoctorCheck {
	if (r.exitCode !== 0) return warning("sleep", "could not read pmset -g: check the Mac never sleeps");
	if (/^\s*SleepDisabled\s+1\s*$/m.test(r.stdout)) return { name: "sleep", ok: true, detail: "sleep disabled" };
	const minutes = /^\s*sleep\s+(\d+)/m.exec(r.stdout)?.[1];
	if (minutes === undefined) return warning("sleep", "could not read the sleep setting from pmset -g");
	if (Number(minutes) === 0) return { name: "sleep", ok: true, detail: "never sleeps" };
	return warning(
		"sleep",
		`the Mac sleeps after ${minutes} min idle and the runner drops offline: System Settings → Energy → Prevent automatic sleeping (or sudo pmset -a sleep 0)`
	);
}

/** `defaults read /Library/Preferences/com.apple.loginwindow autoLoginUser`: set = on. */
export function autoLoginCheck(r: ExecResult): DoctorCheck {
	if (r.exitCode === 0 && r.stdout.trim() !== "") return { name: "auto-login", ok: true, detail: "on" };
	return warning(
		"auto-login",
		"off: after a restart the runner stays offline until someone logs in (System Settings → Users & Groups → Automatically log in as; FileVault must be off for it)"
	);
}

/** `launchctl print-disabled system`: `"com.openssh.sshd" => enabled` = Remote Login on. */
export function remoteLoginCheck(r: ExecResult): DoctorCheck {
	if (r.exitCode !== 0) return warning("remote-login", "could not read whether Remote Login is on");
	if (/"com\.openssh\.sshd"\s*=>\s*(enabled|false)/.test(r.stdout)) {
		return warning(
			"remote-login",
			"Remote Login (ssh) is on: an enrolled runner needs no inbound ssh, so turn it off unless you use it (System Settings → General → Sharing → Remote Login)"
		);
	}
	return { name: "remote-login", ok: true, detail: "off" };
}

function tokenFileProblem(path: string): string | undefined {
	if (!existsSync(path)) return `credential file missing (${path}): warden host unenroll, then warden host enroll`;
	const mode = statSync(path).mode & 0o777;
	return mode & 0o077 ? `credential file ${path} is mode ${mode.toString(8)}, not 600: chmod 600 it` : undefined;
}

/** A stat older than this and the relay already shows the runner offline (`STAT_MISSED_OFFLINE` missed stats). */
const STAT_STALE_MS = STAT_MISSED_OFFLINE * STAT_INTERVAL_MS;

/**
 * The uplink, read from when it last sent a `stat` (it stores the time after each one), however it runs: the
 * LaunchAgent, or `warden host uplink` by hand (`enroll --no-service`, any runner off macOS). Stale = fail.
 */
export function uplinkCheck(sentAt: number | undefined, now: number, os: NodeJS.Platform = "darwin"): DoctorCheck {
	const start = os === "linux" ? "warden host bootstrap" : "warden host service start";
	if (sentAt === undefined) {
		return warning(
			"uplink",
			`no stat sent yet: ${start} (or warden host uplink, if this runner was enrolled with --no-service)`
		);
	}
	const ago = Math.max(0, Math.round((now - sentAt) / 1000));
	if (now - sentAt <= STAT_STALE_MS) return { name: "uplink", ok: true, detail: `last stat sent ${ago}s ago` };
	return {
		name: "uplink",
		ok: false,
		detail: `last stat sent ${ago}s ago, so the runner shows offline: ${start} (or warden host uplink, if this runner was enrolled with --no-service)`,
	};
}

/** The LaunchAgent. Not installed is a supported setup (`enroll --no-service`, the uplink run by hand): a warning. */
function serviceCheck(state: ServiceState): DoctorCheck {
	if (state.kind === "running") return { name: "service", ok: true, detail: describeService(state) };
	if (state.kind === "not-installed") {
		return warning(
			"service",
			"not installed: fine when you run warden host uplink yourself (enrolled with --no-service); else warden host service start"
		);
	}
	return { name: "service", ok: false, detail: describeService(state) };
}

/** The LaunchAgent (on an enrolled Mac), then the warnings for what takes a Mac offline unseen. */
async function macChecks(ctx: CommandContext, deps: EnrollDeps, enrolled: boolean): Promise<DoctorCheck[]> {
	const checks: DoctorCheck[] = [];
	if (enrolled) {
		const state = await serviceStatus({ env: ctx.env, exec: ctx.exec, uid: deps.uid ?? process.getuid?.() ?? 0 });
		checks.push(serviceCheck(state));
	}
	const [pmset, autoLogin, disabled] = await Promise.all([
		ctx.exec(["pmset", "-g"]),
		ctx.exec(["defaults", "read", "/Library/Preferences/com.apple.loginwindow", "autoLoginUser"]),
		ctx.exec(["launchctl", "print-disabled", "system"]),
	]);
	return [...checks, sleepCheck(pmset), autoLoginCheck(autoLogin), remoteLoginCheck(disabled)];
}

/** `warden doctor`'s live video rows (`stream/report.ts`), as information: one worth a look is a warning, never a fail. */
function streamChecks(ctx: CommandContext, os: NodeJS.Platform, helper: HelperDeps): DoctorCheck[] {
	const rows = streamReport({ ...helper, platform: os, env: ctx.env, wardenHome: wardenHome(ctx.env) });
	return rows.map((r) =>
		r.status === "ok" ? { name: r.name, ok: true, detail: r.detail } : warning(r.name, r.detail)
	);
}

export async function hostLocalDoctor(
	ctx: CommandContext,
	flags: { json?: true },
	deps: LocalDoctorDeps = {}
): Promise<number> {
	const os = ctx.os ?? process.platform;
	const machine = os === "linux" ? "this machine" : "this Mac";
	const checks: DoctorCheck[] = [];
	const enrollment = readEnrollment(ctx);
	if (enrollment === undefined) {
		checks.push({
			name: "enrollment",
			ok: false,
			detail: `${machine} is not enrolled: warden host enroll (or warden host doctor <name> for an ssh host)`,
		});
	} else {
		const problem = tokenFileProblem(enrollment.tokenFile);
		checks.push(
			problem !== undefined
				? { name: "enrollment", ok: false, detail: problem }
				: {
						name: "enrollment",
						ok: true,
						detail: `host ${enrollment.hostId}, org ${enrollment.organizationId}, relay ${enrollment.relayUrl}`,
					}
		);
	}
	if (enrollment !== undefined) checks.push(uplinkCheck(readStatSent(ctx.store()), ctx.now(), os));
	if (os === "linux") checks.push({ name: "kvm", ...kvmReport((deps.kvm ?? kvmState)()) });
	if (os === "darwin") checks.push(...(await macChecks(ctx, deps, enrollment !== undefined)));
	checks.push(...streamChecks(ctx, os, (deps.stream ?? realHelperDeps)()));
	const ok = checks.every((c) => c.ok);
	const label = (c: DoctorCheck) => (!c.ok ? "FAIL" : c.warning ? "warn" : "ok  ");
	emit(
		ctx,
		flags.json === true,
		{ host: enrollment?.hostId ?? null, ok, checks },
		checks.map((c) => `${label(c)} ${c.name}: ${c.detail}`).join("\n"),
		{ scope: "host doctor", detail: enrollment?.hostId ?? machine }
	);
	return ok ? 0 : 1;
}
