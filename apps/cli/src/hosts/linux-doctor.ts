import type { Exec } from "@delacour/warden-core/exec";
import { androidTools } from "@delacour/warden-core/providers/android";
import { isWsl } from "../npm/viewer";
import { type HostCheck, warning } from "./doctor-check";
import type { ServiceEnv } from "./service";
import { lingerCommand, lingers, unitEnvironment } from "./service-systemd";

/**
 * `warden host doctor`'s checks for a Linux or WSL2 runner: can it run an emulator, and what takes it offline unseen
 * (its services stop at logout; Windows ends an idle WSL distro). Warnings only, like the Mac's.
 */

const ACCEL_TIMEOUT_MS = 20_000;
const NOT_FOUND = 127;

/** The Windows scheduled task the docs have a person make; its name is how the doctor finds it. */
export const WSL_TASK = "Warden runner";
/** absolute: `/etc/wsl.conf` can leave the Windows folders off `PATH` */
const SCHTASKS = "/mnt/c/Windows/System32/schtasks.exe";
export const WSL_KEEPALIVE_DOCS = "https://warden.co.nz/docs/sims/hosts#a-windows-machine";

/**
 * `emulator -accel-check` answers both questions: is there an emulator, and can it use KVM. Looked for as a claim does,
 * with the installed service's environment: this shell may name an SDK the service does not know.
 */
export async function emulatorCheck(s: Pick<ServiceEnv, "env" | "exec">): Promise<HostCheck> {
	const name = "android-emulator";
	const service = unitEnvironment(s.env);
	const env = service === undefined ? s.env : { HOME: s.env.HOME, ...service };
	const { emulator } = androidTools(env);
	const r = await s.exec([emulator, "-accel-check"], {
		timeoutMs: ACCEL_TIMEOUT_MS,
		...(service?.PATH !== undefined ? { env: { PATH: service.PATH } } : {}),
	});
	if (r.exitCode === 0) return { name, ok: true, detail: "installed, with KVM acceleration" };
	if (r.exitCode === NOT_FOUND) {
		const install = "install the Android SDK, set ANDROID_HOME and run warden host service start";
		return warning(
			name,
			`the Android emulator was not found, and this runner can run nothing else: ${install}`,
			install
		);
	}
	const enable = isWsl("linux", s.env)
		? "set nestedVirtualization=true under [wsl2] in %UserProfile%\\.wslconfig, run wsl --shutdown"
		: "turn on virtualization in the BIOS";
	const fix = `${enable}, and let this user open /dev/kvm (sudo usermod -aG kvm ${s.env.USER || "<user>"}, then restart)`;
	return warning(name, `the emulator cannot use KVM, so it is too slow to use or does not start: ${fix}`, fix);
}

export async function lingerCheck(s: ServiceEnv): Promise<HostCheck> {
	if (await lingers(s)) return { name: "start-at-boot", ok: true, detail: "on" };
	const fix = lingerCommand(s.env);
	return warning(
		"start-at-boot",
		`off: the runner goes offline when you log out, and stays offline after a restart until you log in: ${fix}`,
		fix
	);
}

/** systemd services do not keep a WSL distro running: Windows ends it soon after its last window closes. */
export async function wslKeepaliveCheck(exec: Exec): Promise<HostCheck> {
	const r = await exec([SCHTASKS, "/query", "/tn", WSL_TASK], { timeoutMs: ACCEL_TIMEOUT_MS });
	if (r.exitCode === 0) return { name: "wsl", ok: true, detail: `the "${WSL_TASK}" task keeps this distro running` };
	const fix = `add the "${WSL_TASK}" task (${WSL_KEEPALIVE_DOCS})`;
	return warning(
		"wsl",
		`Windows stops this distro, and the runner with it, soon after its last window closes: ${fix}`,
		fix
	);
}

export async function linuxChecks(s: ServiceEnv): Promise<HostCheck[]> {
	return Promise.all([emulatorCheck(s), lingerCheck(s), ...(isWsl("linux", s.env) ? [wslKeepaliveCheck(s.exec)] : [])]);
}
