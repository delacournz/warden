import { Link } from "@tanstack/react-router";
import { type KeyboardEvent, type ReactElement, useId, useRef, useState } from "react";
import { ExpandClip } from "@/components/landing/expand-clip";
import { QuietVideo } from "@/components/quiet-video";
import { RichText } from "@/components/rich-text";
import { cn } from "@/lib/cn";
import type { Clip } from "@/lib/landing.data";
import { placementOfTarget, track } from "@/lib/usage/track";
import { useAutoplay, useReducedMotion } from "./demo-video";

/**
 * The device-control clips as tabs: each a real simulator driven by the commands its caption names. Arrow keys move
 * between tabs, as in `InstallCommand`. The selected clip autoplays muted and loops; with reduced motion it rests on
 * its poster (the end state) with controls. A tab change remounts the video so it starts from the beginning. `readMore`
 * off drops the link, for a docs page that is itself the clip's Read more. `controls` off (docs) drops the browser's
 * player chrome for a {@link QuietVideo}, paused and resumed by a click. Each clip has an expand button
 * ({@link ExpandClip}). A tab change is tracked here, keys included, so the tablist is marked `data-tracked`.
 */
export function ClipTabs({
	clips,
	readMore = true,
	controls = true,
}: {
	clips: readonly Clip[];
	readMore?: boolean;
	controls?: boolean;
}): ReactElement | null {
	const [selected, setSelected] = useState(0);
	const reduced = useReducedMotion();
	const id = useId();
	const tabs = useRef<Array<HTMLButtonElement | null>>([]);
	const video = useRef<HTMLVideoElement>(null);
	const media = useRef<HTMLDivElement>(null);
	const clip = clips[selected] ?? clips[0];

	useAutoplay(video, reduced, clip?.id);

	const select = (next: number, target: EventTarget) => {
		const picked = clips[next];
		if (next === selected || !picked) return;
		setSelected(next);
		track({ name: "tab", group: "clip", value: picked.id, placement: placementOfTarget(target) });
	};

	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
		if (step === 0) return;
		event.preventDefault();
		const next = (selected + step + clips.length) % clips.length;
		select(next, event.currentTarget);
		tabs.current[next]?.focus();
	};

	if (!clip) return null;

	return (
		<div className="mx-auto flex w-full flex-col gap-5">
			<div
				aria-label="Device condition"
				className="flex flex-wrap justify-center gap-1"
				data-tracked=""
				onKeyDown={onKeyDown}
				role="tablist"
			>
				{clips.map((c, i) => (
					<button
						aria-controls={`${id}-panel`}
						aria-selected={i === selected}
						className={cn(
							"rounded-full px-4 py-1.5 font-mono text-xs transition-colors",
							i === selected ? "bg-fill text-ink" : "text-ink-2 hover:text-ink"
						)}
						id={`${id}-${c.id}`}
						key={c.id}
						onClick={(event) => select(i, event.currentTarget)}
						ref={(el) => {
							tabs.current[i] = el;
						}}
						role="tab"
						tabIndex={i === selected ? 0 : -1}
						type="button"
					>
						{c.tab}
					</button>
				))}
			</div>
			<div aria-labelledby={`${id}-${clip.id}`} id={`${id}-panel`} role="tabpanel">
				<figure className="flex flex-col gap-3">
					<div className="overflow-hidden rounded-[var(--radius-group)] bg-surface" ref={media}>
						{controls ? (
							<video
								aria-label={`${clip.title} Recorded on a leased simulator.`}
								autoPlay={!reduced}
								className="block aspect-video h-auto w-full"
								controls={reduced}
								key={clip.id}
								loop
								muted
								playsInline
								poster={`${clip.src}.jpg`}
								preload="metadata"
								ref={video}
							>
								<source src={`${clip.src}.mp4`} type="video/mp4" />
							</video>
						) : (
							<QuietVideo
								className="block aspect-video h-auto w-full"
								key={clip.id}
								label={`${clip.title} Recorded on a leased simulator.`}
								src={clip.src}
							/>
						)}
					</div>
					<figcaption className="flex flex-col gap-x-6 gap-y-2 text-start text-ink-2 text-sm leading-relaxed sm:flex-row sm:items-baseline sm:justify-between">
						<span className="max-w-[68ch]">
							<RichText text={clip.caption} />
						</span>
						<span className="flex shrink-0 items-center gap-4">
							<ExpandClip container={media} label={`${clip.title} Recorded on a leased simulator.`} src={clip.src} />
							{readMore ? (
								<Link
									className="font-mono text-[11px] text-ink uppercase tracking-[0.12em] hover:text-accent-text"
									params={{ _splat: clip.href }}
									to="/docs/$"
								>
									Read more →
								</Link>
							) : null}
						</span>
					</figcaption>
				</figure>
			</div>
		</div>
	);
}
