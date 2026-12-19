import type { CandidateNetwork, CandidatePath, PublisherStats } from "./signal.ts";

/** The selected pair, as the HUD names it: `P2P lan` / `P2P tailnet` / `P2P srflx` / `TURN`. */
export function pathLabel(path: CandidatePath | undefined, network: CandidateNetwork | undefined): string {
	if (path === undefined) return "…";
	if (path === "relay") return "TURN";
	if (path === "srflx" || path === "prflx") return "P2P srflx";
	if (network === undefined) return "P2P";
	return network === "loopback" ? "P2P lan" : `P2P ${network}`;
}

/**
 * `59 fps · 0.4 ms · 3.3 Mb/s · P2P lan`: the publisher's last `stats`, with the frames this window decoded per second
 * (`decodedFps`, from its own `getStats`) in place of the sent rate when known.
 */
export function hudLine(s: PublisherStats, decodedFps?: number): string {
	const rtt = s.rttMs === undefined ? "–" : s.rttMs < 10 ? s.rttMs.toFixed(1) : String(Math.round(s.rttMs));
	const mbps = (s.bitrate / 1_000_000).toFixed(1);
	return `${Math.round(decodedFps ?? s.fps)} fps · ${rtt} ms · ${mbps} Mb/s · ${pathLabel(s.path, s.network)}`;
}

/** Frames decoded per second between two `inbound-rtp` video samples; undefined until there are two. */
export function decodedRate(
	prev: { framesDecoded: number; timestamp: number } | undefined,
	next: { framesDecoded: number; timestamp: number }
): number | undefined {
	if (prev === undefined || next.timestamp <= prev.timestamp) return undefined;
	return ((next.framesDecoded - prev.framesDecoded) * 1000) / (next.timestamp - prev.timestamp);
}
