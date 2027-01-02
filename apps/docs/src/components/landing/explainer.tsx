import { type ReactElement, type ReactNode, type RefObject, useEffect, useRef, useState } from "react";
import { RichText } from "@/components/rich-text";
import type { Beat } from "@/lib/landing.scripts";
import { useReducedMotion } from "./demo-video";

/** Whether the element is on screen. Starts `false`, so nothing plays before the observer has looked. */
export function useOnScreen(ref: RefObject<Element | null>): boolean {
	const [on, setOn] = useState(false);
	useEffect(() => {
		const el = ref.current;
		if (!el) return;
		const observer = new IntersectionObserver(([entry]) => setOn(entry?.isIntersecting ?? false), {
			rootMargin: "80px",
		});
		observer.observe(el);
		return () => observer.disconnect();
	}, [ref]);
	return on;
}

/**
 * Plays a script's beats on a timer and loops it after `rest` ms. The first render (server and client alike) is the
 * still frame, and stays the frame under reduced motion; motion starts only once the frame is on screen and runs only
 * while it is and the visitor hasn't paused it. New `beats` (a mode toggle) restart it, or while halted rest on their
 * own still frame. `pulse` is the wire the
 * last beat named, with a fresh id each time, so a dot can run along it.
 */
export function useScript<S>({
	start,
	beats,
	still,
	halted,
	reduced,
	rest,
}: {
	start: () => S;
	beats: readonly Beat<S>[];
	still: S;
	halted: boolean;
	reduced: boolean;
	rest: number;
}): { state: S; pulse: { id: number; name: string } | null } {
	const [state, setState] = useState(still);
	const [pulse, setPulse] = useState<{ id: number; name: string } | null>(null);
	const haltedRef = useRef(halted);
	haltedRef.current = halted;
	const begun = useRef(false);
	if (!halted) begun.current = true;

	useEffect(() => {
		if (reduced) {
			setState(still);
			return;
		}
		if (haltedRef.current) {
			setState(still);
			setPulse(null);
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		let cancelled = false;
		let index = 0;
		let current = start();
		let count = 0;
		const schedule = (ms: number) => {
			timer = setTimeout(step, ms);
		};
		const step = () => {
			if (cancelled) return;
			if (haltedRef.current) return schedule(150);
			if (index >= beats.length) {
				index = 0;
				current = start();
				setState(current);
				return schedule(400);
			}
			const beat = beats[index] as Beat<S>;
			current = beat.apply(current);
			setState(current);
			if (beat.pulse) {
				count += 1;
				setPulse({ id: count, name: beat.pulse });
			}
			index += 1;
			const next = beats[index];
			schedule(next ? next.wait : rest);
		};
		const wait = () => {
			if (cancelled) return;
			if (!begun.current || haltedRef.current) {
				timer = setTimeout(wait, 150);
				return;
			}
			setState(current);
			schedule(beats[0]?.wait ?? 0);
		};
		wait();
		return () => {
			cancelled = true;
			if (timer) clearTimeout(timer);
		};
	}, [reduced, beats, start, still, rest]);

	return { state, pulse };
}

/** The pause state every explainer shares: the visitor's toggle, the on-screen check and reduced motion. */
export function useExplainer(): {
	frame: RefObject<HTMLElement | null>;
	reduced: boolean;
	paused: boolean;
	setPaused: (paused: boolean) => void;
	halted: boolean;
} {
	const frame = useRef<HTMLElement | null>(null);
	const reduced = useReducedMotion();
	const onScreen = useOnScreen(frame);
	const [paused, setPaused] = useState(false);
	return { frame, reduced, paused, setPaused, halted: paused || !onScreen };
}

/**
 * The sheet an explainer sits on: a bar (its own controls, then Pause/Play), the stage, and a caption. The stage is
 * one `role="img"` with the whole sequence in its label, so the moving parts are never read out one by one; the
 * controls sit outside it. Pause stops the script and every CSS animation inside (`data-paused`), for WCAG 2.2.2.
 * Under reduced motion the stage rests on its last frame and there is nothing to pause.
 */
export function ExplainerFrame({
	frame,
	label,
	caption,
	controls,
	paused,
	setPaused,
	reduced,
	children,
	className,
	stage = true,
}: {
	frame: RefObject<HTMLElement | null>;
	label: string;
	caption: string;
	controls?: ReactNode;
	paused: boolean;
	setPaused: (paused: boolean) => void;
	reduced: boolean;
	children: ReactNode;
	className?: string;
	stage?: boolean;
}): ReactElement {
	return (
		<figure
			className={`explainer flex flex-col overflow-hidden rounded-[var(--radius-group)] border border-hairline bg-surface text-start ${className ?? ""}`}
			data-paused={paused || reduced ? "" : undefined}
			ref={(el) => {
				frame.current = el;
			}}
		>
			<div className="flex min-h-12 flex-wrap items-center gap-2 border-hairline border-b px-3 py-2">
				{controls}
				{reduced ? null : (
					<button
						aria-pressed={paused}
						className="ms-auto inline-flex items-center gap-2 rounded-full border border-hairline px-3 py-1.5 font-mono text-[12px] text-ink transition-colors hover:border-ink"
						onClick={() => setPaused(!paused)}
						type="button"
					>
						<PlayPauseIcon paused={paused} />
						{paused ? "Play" : "Pause"}
					</button>
				)}
			</div>
			{stage ? (
				<div aria-label={label} className="relative" role="img">
					{children}
				</div>
			) : (
				children
			)}
			<figcaption className="border-hairline border-t px-4 py-3 font-mono text-[11px] text-ink-2 leading-relaxed">
				<RichText text={caption} />
			</figcaption>
		</figure>
	);
}

function PlayPauseIcon({ paused }: { paused: boolean }): ReactElement {
	return (
		<svg aria-hidden="true" className="size-3" fill="currentColor" viewBox="0 0 12 12">
			{paused ? <path d="M3 1.5v9l7.5-4.5z" /> : <path d="M2.5 1.5h2.5v9H2.5zM7 1.5h2.5v9H7z" />}
		</svg>
	);
}

/** A two-or-more way switch in an explainer's bar: one pressed button per option. */
export function Segmented<K extends string>({
	label,
	options,
	value,
	onChange,
}: {
	label: string;
	options: readonly { key: K; text: string }[];
	value: K;
	onChange: (key: K) => void;
}): ReactElement {
	return (
		<fieldset className="flex gap-1">
			<legend className="sr-only">{label}</legend>
			{options.map((option) => (
				<button
					aria-pressed={option.key === value}
					className="rounded-full px-3 py-1.5 font-mono text-[12px] text-ink-2 transition-colors hover:text-ink aria-pressed:bg-fill aria-pressed:text-ink"
					key={option.key}
					onClick={() => onChange(option.key)}
					type="button"
				>
					{option.text}
				</button>
			))}
		</fieldset>
	);
}
