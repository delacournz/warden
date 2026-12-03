import { hudLine } from "./hud.ts";
import type { PublisherStats } from "./signal.ts";

/** The stream HUD: one small line over the picture's top edge, never in the way of input. */
export function Hud({ stats, decodedFps }: { stats: PublisherStats; decodedFps: number | undefined }) {
	return (
		<p className="pointer-events-none absolute top-2 left-1/2 z-10 -translate-x-1/2 whitespace-nowrap rounded-md bg-black/55 px-2 py-0.5 font-mono text-[10px] text-white/90 tabular-nums">
			{hudLine(stats, decodedFps)}
		</p>
	);
}
