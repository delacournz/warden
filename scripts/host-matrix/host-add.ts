/**
 * The `warden host add …` line `host attach` prints, taken apart for `--host-add`. It comes from another machine, so
 * only the flags attach itself prints are passed on.
 */
import { err, ok, type Result } from "@delacour/warden-types/result";
import { shellSplit } from "../../apps/cli/src/hosts/ssh";

export type HostAdd = { name: string; args: string[] };

const VALUED = new Set(["--ssh", "--jump", "--host-key"]);
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** `args` holds only flags from the list above, each with its value, and `--granted`. */
function onlyAttachFlags(args: readonly string[]): boolean {
	for (let i = 0; i < args.length; i++) {
		const word = args[i] ?? "";
		if (word === "--granted") continue;
		if (!VALUED.has(word) || args[i + 1] === undefined) return false;
		i++;
	}
	return true;
}

export function parseHostAdd(line: string): Result<HostAdd> {
	const words = shellSplit(line.trim());
	const refused = err("--host-add: the `warden host add …` line host attach printed");
	if (!words.success) return refused;
	const [warden, host, add, name, ...args] = words.data;
	if (warden !== "warden" || host !== "host" || add !== "add" || !name || !NAME.test(name)) return refused;
	const complete = args.includes("--ssh") && args.includes("--host-key");
	return complete && onlyAttachFlags(args) ? ok({ name, args }) : refused;
}
