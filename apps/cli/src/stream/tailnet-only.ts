import { isTailnetAddr } from "../hosts/relay-protocol";
import { tagged } from "./relay";

/** `candidate:<foundation> <component> <transport> <priority> <address> <port> typ …`, with a tailnet address */
function onTailnet(candidate: string): boolean {
	const [, , , , address = "", port = ""] = candidate.trim().split(/\s+/);
	return isTailnetAddr(`${address}:${port}`);
}

function tailnetSdp(sdp: string): string {
	return sdp
		.split(/\r\n|\r|\n/)
		.filter((line) => !line.startsWith("a=candidate:") || onTailnet(line.slice("a=".length)))
		.join("\r\n");
}

/**
 * One of the viewer's signalling lines with every candidate off the tailnet taken out, or undefined to drop the line:
 * the publisher is never told an address outside it. A browser hides its own address behind an mDNS name, which goes
 * too: the viewer's checks reach the publisher's tailnet socket and that is how it learns where to answer. Written out
 * again from what was checked, so the publisher cannot read the line another way.
 */
export function tailnetOnly(line: Uint8Array): Uint8Array | undefined {
	const parsed = tagged(line);
	if (parsed === undefined) return undefined;
	const { t, message } = parsed;
	const { candidate, sdp } = message;
	if (t === "candidate" && (typeof candidate !== "string" || !onTailnet(candidate))) return undefined;
	const safe = typeof sdp === "string" ? { ...message, sdp: tailnetSdp(sdp) } : message;
	return new TextEncoder().encode(`${JSON.stringify(safe)}\n`);
}
