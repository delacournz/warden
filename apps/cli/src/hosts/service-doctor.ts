import { existsSync, statSync } from "node:fs";
import type { ExecResult } from "@delacour/warden-core/exec";
import type { CommandContext } from "../context";
import { emit } from "../output";
import type { EnrollDeps } from "./enroll";
import { readEnrollment } from "./enroll-store";
import { readStatSent } from "./policy";
import { describeService, serviceStatus } from "./service";

/**
 * `warden host doctor` with no name, on an enrolled runner Mac: the enrolment and the uplink service (either
 * failing = exit 1), plus warnings for what takes a runner offline unseen (the Mac sleeps; no auto-login, so a
 * restart leaves no GUI session for the LaunchAgent) and for Remote Login left on (an enrolled runner needs no
 * inbound ssh). Warnings never fail the doctor.
 */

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
	if (!existsSync(path)) return `credential file missing (${path}): warden host unenroll, then enroll again`;
	const mode = statSync(path).mode & 0o777;
	return mode & 0o077 ? `credential file ${path} is mode ${mode.toString(8)}, not 600: chmod 600 it` : undefined;
}

/** When the uplink last sent a `stat` (it stores the time after each one). */
function lastStat(ctx: CommandContext): string {
	const at = readStatSent(ctx.store());
	if (at === undefined) return "no stat sent yet";
	return `last stat sent ${Math.max(0, Math.round((ctx.now() - at) / 1000))}s ago`;
}

export async function hostLocalDoctor(
	ctx: CommandContext,
	flags: { json?: true },
	deps: EnrollDeps = {}
): Promise<number> {
	const checks: DoctorCheck[] = [];
	const enrollment = readEnrollment(ctx);
	if (enrollment === undefined) {
		checks.push({
			name: "enrollment",
			ok: false,
			detail: "this Mac is not enrolled: warden host enroll (or warden host doctor <name> for an ssh host)",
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
	if ((ctx.os ?? process.platform) === "darwin") {
		if (enrollment !== undefined) {
			const state = await serviceStatus({ env: ctx.env, exec: ctx.exec, uid: deps.uid ?? process.getuid?.() ?? 0 });
			const running = state.kind === "running";
			const detail = running ? `${describeService(state)}, ${lastStat(ctx)}` : describeService(state);
			checks.push({ name: "service", ok: running, detail });
		}
		const [pmset, autoLogin, disabled] = await Promise.all([
			ctx.exec(["pmset", "-g"]),
			ctx.exec(["defaults", "read", "/Library/Preferences/com.apple.loginwindow", "autoLoginUser"]),
			ctx.exec(["launchctl", "print-disabled", "system"]),
		]);
		checks.push(sleepCheck(pmset), autoLoginCheck(autoLogin), remoteLoginCheck(disabled));
	}
	const ok = checks.every((c) => c.ok);
	const label = (c: DoctorCheck) => (!c.ok ? "FAIL" : c.warning ? "warn" : "ok  ");
	emit(
		ctx,
		flags.json === true,
		{ host: enrollment?.hostId ?? null, ok, checks },
		checks.map((c) => `${label(c)} ${c.name}: ${c.detail}`).join("\n"),
		{ scope: "host doctor", detail: enrollment?.hostId ?? "this Mac" }
	);
	return ok ? 0 : 1;
}
