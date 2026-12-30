import type { Result } from "@delacour/warden-types/result";
import {
	installService,
	type ServiceEnv,
	type ServiceState,
	servicePaths,
	serviceStatus,
	startService,
	stopService,
	uninstallService,
} from "./service";
import {
	installUnit,
	startUnit,
	stopUnit,
	systemdPaths,
	systemdProblem,
	uninstallUnit,
	unitStatus,
} from "./service-systemd";

/** What keeps the uplink running on this OS: a LaunchAgent on a Mac, a systemd user service on Linux and in WSL2. */
export type BackgroundService = {
	kind: "launchd" | "systemd";
	/** what defines it: the plist or the unit file */
	file: string;
	log: string;
	/** why it cannot run on this machine, or undefined */
	problem: () => Promise<string | undefined>;
	install: (self: readonly string[]) => void;
	status: () => Promise<ServiceState>;
	start: () => Promise<Result<ServiceState>>;
	stop: () => Promise<Result<ServiceState>>;
	uninstall: () => Promise<Result<ServiceState>>;
};

/** Undefined on an OS warden has no service for. */
export function backgroundService(os: NodeJS.Platform, s: ServiceEnv): BackgroundService | undefined {
	if (os === "darwin") {
		const { plist, stdout } = servicePaths(s.env);
		return {
			kind: "launchd",
			file: plist,
			log: stdout,
			problem: async () => undefined,
			install: (self) => void installService(s, self),
			status: () => serviceStatus(s),
			start: () => startService(s),
			stop: () => stopService(s),
			uninstall: () => uninstallService(s),
		};
	}
	if (os !== "linux") return undefined;
	const { unit, stdout } = systemdPaths(s.env);
	return {
		kind: "systemd",
		file: unit,
		log: stdout,
		problem: () => systemdProblem(s),
		install: (self) => void installUnit(s, self),
		status: () => unitStatus(s),
		start: () => startUnit(s),
		stop: () => stopUnit(s),
		uninstall: () => uninstallUnit(s),
	};
}

/** What a message calls the computer it runs on. */
export function thisMachine(os: NodeJS.Platform = process.platform): string {
	return os === "darwin" ? "this Mac" : "this machine";
}
