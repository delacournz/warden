/**
 * A logging `xcrun` / `adb` first on the laptop's PATH. The laptop and the host are one machine here, so its device
 * tools would work on the host's simulator: a call naming the claimed udid is refused and reported instead.
 */

export type ShimTool = "xcrun" | "adb";
export type ShimCall = { tool: ShimTool; args: string[] };

const RECORD = "\x1e";

const quote = (word: string): string => `'${word.replaceAll("'", "'\\''")}'`;

export function shimScript(o: { tool: ShimTool; real?: string; log: string; udidFile: string }): string {
	return [
		"#!/bin/sh",
		`{ printf '%s' ${quote(o.tool)}; for a in "$@"; do printf '\\t%s' "$a"; done; printf '\\036'; } >> ${quote(o.log)}`,
		`udid=$(cat ${quote(o.udidFile)} 2>/dev/null)`,
		'if [ -n "$udid" ]; then for a in "$@"; do case "$a" in *"$udid"*) exit 97;; esac; done; fi',
		o.real === undefined ? "exit 127" : `exec ${quote(o.real)} "$@"`,
		"",
	].join("\n");
}

const isTool = (word: string | undefined): word is ShimTool => word === "xcrun" || word === "adb";

export function parseShimLog(log: string): ShimCall[] {
	// the last piece is what follows the final separator: nothing, or a record still being written
	return log
		.split(RECORD)
		.slice(0, -1)
		.flatMap((line) => {
			const [tool, ...args] = line.split("\t");
			return isTool(tool) ? [{ tool, args }] : [];
		});
}

/** The one laptop-side call on a host's device that exists today: the driver's `log config` (RSP-P2-01). */
export function isKnownDeviceCall(call: ShimCall, udid: string): boolean {
	const [simctl, spawn, device, log, config] = call.args;
	return (
		call.tool === "xcrun" &&
		simctl === "simctl" &&
		spawn === "spawn" &&
		device === udid &&
		log === "log" &&
		config === "config"
	);
}

export function deviceCalls(calls: readonly ShimCall[], udid: string): { known: ShimCall[]; unexpected: ShimCall[] } {
	const naming = calls.filter((c) => c.args.some((a) => a.includes(udid)));
	return {
		known: naming.filter((c) => isKnownDeviceCall(c, udid)),
		unexpected: naming.filter((c) => !isKnownDeviceCall(c, udid)),
	};
}
