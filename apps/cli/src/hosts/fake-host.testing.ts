import { basename } from "node:path";
import { bunExec, type Exec, type ExecResult } from "@delacour/warden-core/exec";

/** A host as `run --host` / `batch --host` see it over ssh, recording what runs there and any device tool run here. */
export type FakeHost = {
	exec: Exec;
	/** every warden command run on the host, argv after `warden` */
	remote: string[][];
	/** every device tool run on this machine */
	local: string[][];
};

const DEVICE_TOOLS = new Set(["xcrun", "adb", "emulator", "osascript"]);

const ok = (stdout: string): ExecResult => ({ exitCode: 0, stdout, stderr: "" });

function answer(args: readonly string[]): ExecResult {
	const [verb] = args;
	if (verb === "claim") {
		const at = args.indexOf("--count");
		const count = at < 0 ? 1 : Number(args[at + 1]);
		const leases = Array.from({ length: count }, (_, i) => ({
			leaseId: `R${i + 1}`,
			platform: args[1],
			udid: `HOST-UDID-${i + 1}`,
			name: `warden-iphone-${i + 1}`,
			action: "boot",
		}));
		return ok(JSON.stringify({ leases }));
	}
	if (verb === "heartbeat") return ok('{"heartbeat":[],"unknown":[]}');
	return ok(JSON.stringify({ released: args.filter((a) => /^R\d+$/.test(a)), shutdown: [], notes: [] }));
}

export function fakeHost(): FakeHost {
	const remote: string[][] = [];
	const local: string[][] = [];
	const exec: Exec = async (cmd, opts) => {
		if (DEVICE_TOOLS.has(basename(cmd[0] ?? ""))) {
			local.push([...cmd]);
			return { exitCode: 1, stdout: "", stderr: "no device tool runs here on a host run" };
		}
		if (cmd[0] !== "ssh" && !cmd.includes("__relay-dial")) return bunExec(cmd, opts);
		const args = cmd.slice(cmd.indexOf("warden") + 1);
		remote.push([...args]);
		return answer(args);
	};
	return { exec, remote, local };
}

/** The remote lease id `WARDEN_HOST_DRIVER` serves. */
export function driverLease(value: string | undefined): string | undefined {
	const argv: unknown = JSON.parse(value ?? "[]");
	const words = Array.isArray(argv) ? argv.join(" ") : "";
	return /__driver-serve'? '?--lease'? '?([A-Za-z0-9_]+)/.exec(words)?.[1];
}
