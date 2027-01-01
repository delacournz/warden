/**
 * The word the relay audits: the warden command after a leading warden binary, as it reads a relayed `open`. Made to
 * fit the frame, because the relay drops one that does not and the dial would hang.
 */
export function commandWord(cmd: readonly string[]): string {
	const [first = "", next = ""] = cmd;
	const isBinary = /(^|\/)warden$/.test(first);
	const word = !isBinary ? first : next === "" || next.startsWith("-") ? "warden" : next;
	return word.replace(/\s+/g, "_").slice(0, 64) || "-";
}
