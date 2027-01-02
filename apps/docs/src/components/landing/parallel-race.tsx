import { type ReactElement, useEffect, useRef, useState } from "react";
import { PARALLEL } from "@/lib/landing.data";
import { raceAt } from "@/lib/landing.scripts";
import { ExplainerFrame, useExplainer } from "./explainer";

const { run } = PARALLEL;

/** Seconds the finished race holds before it starts again. */
const HOLD = 120;

/**
 * M3, the measured run as a race: the 37 specs dealt across five simulator lanes against one serial lane, on the real
 * times (3m25s and 13m55s) played `PARALLEL.speed`× faster. The clocks stop at the measured times. The still frame is
 * the finished race.
 */
export function ParallelRace(): ReactElement {
	const { frame, reduced, paused, setPaused, halted } = useExplainer();
	const [seconds, setSeconds] = useState<number>(run.serialSeconds);
	const haltedRef = useRef(halted);
	haltedRef.current = halted;
	const started = useRef(false);
	if (!halted) started.current = true;

	useEffect(() => {
		if (reduced) {
			setSeconds(run.serialSeconds);
			return;
		}
		let raf = 0;
		let last = 0;
		let elapsed = 0;
		const tick = (now: number) => {
			const dt = last ? now - last : 0;
			last = now;
			if (started.current && !haltedRef.current) {
				elapsed += (dt / 1000) * PARALLEL.speed;
				if (elapsed > run.serialSeconds + HOLD) elapsed = 0;
				setSeconds(elapsed);
			}
			raf = requestAnimationFrame(tick);
		};
		raf = requestAnimationFrame(tick);
		return () => cancelAnimationFrame(raf);
	}, [reduced]);

	const frameAt = raceAt(seconds);

	return (
		<ExplainerFrame
			caption={PARALLEL.caption}
			controls={<span className="font-mono text-[12px] text-ink-2">{PARALLEL.bar}</span>}
			frame={frame}
			label={PARALLEL.label}
			paused={paused}
			reduced={reduced}
			setPaused={setPaused}
		>
			<div className="px-4 pt-4 pb-1.5">
				{frameAt.lanes.map((count, lane) => (
					<Lane
						count={count}
						done={seconds >= run.parallelSeconds ? run.parallel : ""}
						key={`lane-${lane + 1}`}
						label={`${PARALLEL.lanes.device}${lane + 1}`}
						slots={Math.ceil(run.specs / run.devices)}
						tone="accent"
					/>
				))}
				<div className="mt-3.5 border-hairline border-t pt-3.5">
					<Lane
						count={frameAt.serial}
						done={seconds >= run.serialSeconds ? run.serial : ""}
						label={PARALLEL.lanes.serial}
						slots={run.specs}
						tone="ink"
					/>
				</div>
			</div>
			<div className="flex flex-wrap items-baseline gap-7 px-4 pt-1.5 pb-3.5">
				<Clock label={`${run.devices} simulators · ${run.parallelPassed}`} time={frameAt.parallelClock} tone="accent" />
				<Clock label={`1 simulator · ${run.serialPassed}`} time={frameAt.serialClock} tone="ink" />
			</div>
		</ExplainerFrame>
	);
}

/** One lane: a label, a track of `slots` equal cells of which `count` are filled, and its finish time once done. */
function Lane({
	label,
	count,
	slots,
	done,
	tone,
}: {
	label: string;
	count: number;
	slots: number;
	done: string;
	tone: "accent" | "ink";
}): ReactElement {
	return (
		<div className="mb-2 grid grid-cols-[8.2em_minmax(0,1fr)_4.5em] items-center gap-2.5 font-mono text-[11px] text-ink-2 leading-none">
			<span className="truncate">{label}</span>
			<div className="flex h-[18px] gap-0.5 overflow-hidden rounded-[3px] bg-fill p-0.5">
				{Array.from({ length: slots }, (_, i) => (
					<i
						className={`h-full flex-1 origin-left rounded-[2px] transition-transform duration-200 ${tone === "accent" ? "bg-accent" : "bg-ink"} ${i < count ? "scale-x-100" : "scale-x-0"}`}
						key={`${label}-${i}`}
					/>
				))}
			</div>
			<span className="text-end font-medium text-ink tabular-nums">{done}</span>
		</div>
	);
}

function Clock({ time, label, tone }: { time: string; label: string; tone: "accent" | "ink" }): ReactElement {
	return (
		<div>
			<b
				className={`block text-[2.1rem] tabular-nums leading-none tracking-[-0.03em] [font-variation-settings:'wdth'_125,'wght'_800] ${tone === "accent" ? "text-accent" : "text-ink"}`}
			>
				{time}
			</b>
			<span className="mt-1 block font-mono text-[11px] text-ink-2">{label}</span>
		</div>
	);
}
