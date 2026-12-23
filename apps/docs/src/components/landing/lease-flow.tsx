import {
	Fragment,
	type ReactElement,
	type RefObject,
	useCallback,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { LEASE_FLOW } from "@/lib/landing.data";
import { type FlowDevice, flowFinal, flowScript, flowStart } from "@/lib/landing.scripts";
import { type Box, outWire } from "@/lib/landing.wires";
import { ExplainerFrame, Segmented, useExplainer, useScript } from "./explainer";

type Wire = { id: string; d: string; on: boolean };
type Mode = "one" | "host";

/** Where the first agent's taps land on its phone, as % of the screen: three taps, one per beat. */
const TAPS = [
	{ left: 20, top: 30 },
	{ left: 55, top: 55 },
	{ left: 35, top: 72 },
] as const;

/**
 * M1, the hero's lease flow: two Claude Code sessions and Codex type `warden claim` on a Mac with two boot slots; each
 * claim is a transaction in `warden.db`, a row lands, and a simulator boots and is leased. The third queues until Codex
 * releases, or, in "Plus a host" mode, claims on another Mac with `--host`. Rendered in HTML: the wires are SVG
 * paths measured from the laid-out boxes and re-measured on resize, and a dot runs along each new one. A wire to a host
 * phone stacked under this Mac goes round it (`outWire`).
 */
export function LeaseFlow(): ReactElement {
	const { frame, reduced, paused, setPaused, halted } = useExplainer();
	const [mode, setMode] = useState<Mode>("one");
	const hosted = mode === "host";
	const beats = useMemo(() => flowScript(hosted), [hosted]);
	const still = useMemo(() => flowFinal(hosted), [hosted]);
	const { state, pulse } = useScript({
		start: flowStart,
		beats,
		still,
		halted,
		reduced,
		rest: 4200,
	});

	const stage = useRef<HTMLDivElement>(null);
	const db = useRef<HTMLDivElement>(null);
	const chips = useRef<Array<HTMLDivElement | null>>([]);
	const phones = useRef(new Map<string, HTMLDivElement>());
	const localBox = useRef<HTMLDivElement>(null);
	const [wires, setWires] = useState<{ box: string; paths: Wire[] }>({ box: "0 0 0 0", paths: [] });

	const measure = useCallback(() => {
		const root = stage.current?.getBoundingClientRect();
		const band = db.current?.getBoundingClientRect();
		if (!root || !band) return;
		const clampX = (x: number) => Math.min(Math.max(x, band.left - root.left + 14), band.right - root.left - 14);
		const mac = localBox.current?.getBoundingClientRect();
		const around: Box | undefined = mac && {
			left: mac.left - root.left,
			right: mac.right - root.left,
			top: mac.top - root.top,
			bottom: mac.bottom - root.top,
		};
		const paths: Wire[] = [];
		chips.current.forEach((chip, i) => {
			if (!chip) return;
			const c = chip.getBoundingClientRect();
			const x = c.left - root.left + c.width / 2;
			const y = c.bottom - root.top;
			const top = band.top - root.top;
			const mid = (y + top) / 2;
			paths.push({
				id: `in-${i}`,
				d: `M${x} ${y} V${mid} H${clampX(x)} V${top}`,
				on: state.chips[i]?.state !== "idle",
			});
		});
		for (const link of state.links) {
			const chip = chips.current[link.agent];
			const phone = phones.current.get(link.device);
			if (!chip || !phone || phone.offsetParent === null) continue;
			const c = chip.getBoundingClientRect();
			const p = phone.getBoundingClientRect();
			const x = clampX(c.left - root.left + c.width / 2);
			const y = band.bottom - root.top;
			const px = p.left - root.left + p.width / 2;
			const top = p.top - root.top;
			const hosted = state.devices.find((d) => d.id === link.device)?.machine === "host";
			paths.push({
				id: `out-${link.agent}`,
				d: outWire({ x, y, px, top, stage: root.width, around: hosted ? around : undefined }),
				on: true,
			});
		}
		const box = `0 0 ${root.width} ${root.height}`;
		setWires((prev) =>
			prev.box === box && JSON.stringify(prev.paths) === JSON.stringify(paths) ? prev : { box, paths }
		);
	}, [state]);

	useLayoutEffect(() => {
		measure();
	}, [measure]);

	useLayoutEffect(() => {
		const el = stage.current;
		if (!el) return;
		const observer = new ResizeObserver(() => measure());
		observer.observe(el);
		return () => observer.disconnect();
	}, [measure]);

	const pulsePath = pulse ? wires.paths.find((wire) => wire.id === pulse.name) : undefined;
	const local = state.devices.filter((d) => d.machine === "local");
	const host = state.devices.filter((d) => d.machine === "host");

	return (
		<ExplainerFrame
			caption={LEASE_FLOW.caption}
			controls={
				<Segmented
					label="Machines"
					onChange={setMode}
					options={[
						{ key: "one", text: LEASE_FLOW.modes.one },
						{ key: "host", text: LEASE_FLOW.modes.host },
					]}
					value={mode}
				/>
			}
			frame={frame}
			label={LEASE_FLOW.label}
			paused={paused}
			reduced={reduced}
			setPaused={setPaused}
		>
			<div className="relative px-3 pt-4 pb-5 text-start sm:px-4" ref={stage}>
				<div className="relative z-[3] grid grid-cols-2 gap-2.5 md:grid-cols-3">
					{LEASE_FLOW.agents.map((agent, i) => {
						const chip = state.chips[i];
						return (
							<div
								className={`overflow-hidden rounded-[var(--radius-group)] border bg-surface transition-colors duration-300 ${i === LEASE_FLOW.agents.length - 1 ? "col-span-2 md:col-span-1" : ""} ${chip?.state === "on" ? "border-ink" : "border-hairline"} ${chip?.state === "queued" ? "border-dashed" : ""}`}
								key={`${agent.agent}-${agent.worktree}`}
								ref={(el) => {
									chips.current[i] = el;
								}}
							>
								<div className="flex items-center gap-1.5 overflow-hidden whitespace-nowrap border-hairline border-b px-2 py-1.5 font-mono text-[10.5px] text-ink-2">
									<span className="flex-none rounded-[3px] border border-ink-2 px-1 py-0.5 font-medium text-[9.5px] text-ink leading-none">
										{agent.via}
									</span>
									<span className="truncate">
										{agent.agent} · {agent.worktree}
									</span>
								</div>
								<div className="min-h-[66px] px-2 py-1.5 font-mono text-[10.5px] leading-normal">
									<div className="min-h-[3em] text-ink">
										<span className="text-accent-text">$ </span>
										{chip?.command.split(" ").map((word, k) => (
											<Fragment key={`${k}-${word}`}>
												<span className="whitespace-nowrap">{word}</span>{" "}
											</Fragment>
										))}
									</div>
									<div className="truncate text-ink-2">
										<ChipResult text={chip?.result ?? ""} />
									</div>
								</div>
							</div>
						);
					})}
				</div>

				<div
					className="relative z-[1] mx-auto mt-8 max-w-[640px] rounded-[var(--radius-group)] border border-ink bg-surface md:mt-11"
					ref={db}
				>
					<div className="flex justify-between gap-2 border-hairline border-b px-2.5 py-1.5 font-mono text-[10.5px] text-ink-2">
						<span>{LEASE_FLOW.db}</span>
						<span className={`transition-colors ${state.tx.hot ? "text-accent-text" : ""}`}>{state.tx.text}</span>
					</div>
					<div className="h-[75px] overflow-hidden font-mono text-[11px] leading-[1.45]">
						{state.rows.map((row) => (
							<div
								className="grid h-[25px] landing-enter grid-cols-[3.2em_minmax(0,1fr)_7.4em] items-center gap-2 border-hairline border-b px-2.5 text-ink md:grid-cols-[3.6em_minmax(0,1fr)_minmax(0,1fr)_7.4em]"
								key={`${row.id}-${row.agent}-${row.worktree}`}
							>
								<span>{row.id}</span>
								<span className="truncate">{row.agent}</span>
								<span className="hidden truncate text-ink-2 md:block">{row.worktree}</span>
								<span
									className={`whitespace-nowrap text-end ${row.state === "leased" ? "text-accent-text" : "text-ink-2"}`}
								>
									{row.state === "leased" && row.host ? "leased · ssh" : row.state}
								</span>
							</div>
						))}
					</div>
				</div>

				<div className={`relative z-[1] mt-8 grid gap-3 md:mt-11 ${hosted ? "md:grid-cols-2" : ""}`}>
					<Machine
						boxRef={localBox}
						devices={local}
						name={LEASE_FLOW.local.name}
						note={LEASE_FLOW.local.note}
						phones={phones}
						tap={state.tap}
					/>
					{hosted ? (
						<Machine devices={host} name={LEASE_FLOW.host.name} note={LEASE_FLOW.host.note} phones={phones} tap={-1} />
					) : null}
				</div>

				<svg
					aria-hidden="true"
					className="pointer-events-none absolute inset-0 z-[2] size-full overflow-visible"
					viewBox={wires.box}
				>
					{wires.paths.map((wire) => (
						<path
							className={wire.on ? "stroke-accent-text" : "stroke-hairline"}
							d={wire.d}
							fill="none"
							key={wire.id}
							strokeDasharray="4 4"
							strokeWidth={1.2}
						/>
					))}
					{pulse && pulsePath && !reduced ? <Pulse d={pulsePath.d} key={pulse.id} /> : null}
				</svg>
			</div>
		</ExplainerFrame>
	);
}

/** A chip's result line: "leased" and "queued" in the accent, the rest in Ink 2. */
function ChipResult({ text }: { text: string }): ReactElement {
	const [head, ...rest] = text.split(" ");
	if (head === "leased" || head === "queued") {
		return (
			<>
				<b className="font-medium text-accent-text">{head}</b> {rest.join(" ")}
			</>
		);
	}
	return <>{text || " "}</>;
}

/** A dot that runs once along a wire, then is gone. */
function Pulse({ d }: { d: string }): ReactElement | null {
	const [done, setDone] = useState(false);
	useLayoutEffect(() => {
		const timer = setTimeout(() => setDone(true), 650);
		return () => clearTimeout(timer);
	}, []);
	if (done) return null;
	return (
		<circle className="fill-accent" r={3.5}>
			<animateMotion
				dur="0.6s"
				fill="freeze"
				path={d}
				ref={(el) => {
					if (el instanceof SVGAnimationElement) el.beginElement();
				}}
			/>
		</circle>
	);
}

/** One Mac and its devices: a header, then a phone per device slot. */
function Machine({
	boxRef,
	name,
	note,
	devices,
	phones,
	tap,
}: {
	boxRef?: RefObject<HTMLDivElement | null>;
	name: string;
	note: string;
	devices: readonly FlowDevice[];
	phones: RefObject<Map<string, HTMLDivElement>>;
	tap: number;
}): ReactElement {
	return (
		<div
			className="landing-enter rounded-[var(--radius-group)] border border-hairline bg-ground px-3 py-2.5"
			ref={boxRef}
		>
			<div className="mb-2.5 flex justify-between font-mono text-[10.5px] text-ink-2">
				<b className="font-medium text-ink">{name}</b>
				<span>{note}</span>
			</div>
			<div className="flex flex-wrap justify-center gap-2 md:gap-4">
				{devices.map((device) => (
					<Phone
						device={device}
						key={device.id}
						phoneRef={(el) => {
							if (el) phones.current.set(device.id, el);
							else phones.current.delete(device.id);
						}}
						tap={tap}
					/>
				))}
			</div>
		</div>
	);
}

/**
 * A device slot: a dashed outline when free, three blinking bars while it boots, the app's bars once leased, and a
 * ring that walks the screen while the first agent drives it.
 */
function Phone({
	device,
	phoneRef,
	tap,
}: {
	device: FlowDevice;
	phoneRef: (el: HTMLDivElement | null) => void;
	tap: number;
}): ReactElement {
	const free = device.state === "free";
	const holder = device.holder === null ? null : LEASE_FLOW.agents[device.holder];
	const at = TAPS[Math.max(0, tap)] ?? TAPS[0];
	return (
		<div className="w-[52px] text-center font-mono text-[9.5px] text-ink-2 leading-snug md:w-16">
			<div
				className={`relative mx-auto mb-1.5 h-20 w-[42px] rounded-[11px] border-[1.5px] px-1 pt-[9px] pb-3 transition-colors duration-300 md:h-24 md:w-[50px] ${free ? "border-hairline border-dashed" : "border-ink bg-surface"}`}
				ref={phoneRef}
			>
				<div className="relative h-full overflow-hidden rounded-[3px]">
					<span
						className={`absolute inset-0 grid place-content-center gap-[3px] transition-opacity duration-300 ${device.state === "booting" ? "opacity-100" : "opacity-0"}`}
					>
						{[0, 150, 300].map((delay) => (
							<i
								className="block h-0.5 w-4 animate-[landing-blink_1s_infinite] bg-ink-2"
								key={delay}
								style={{ animationDelay: `${delay}ms` }}
							/>
						))}
					</span>
					<span
						className={`absolute inset-0 transition-opacity duration-300 ${device.state === "leased" || device.state === "drive" ? "opacity-100" : "opacity-0"}`}
					>
						<b className="mb-1 block h-[9px] rounded-[1px] bg-accent" />
						<i className="mb-1 block h-[5px] rounded-[1px] bg-fill" />
						<i className="mb-1 block h-[5px] w-[70%] rounded-[1px] bg-fill" />
						<i className="mb-1 block h-[5px] rounded-[1px] bg-fill" />
						<i className="mb-1 block h-[5px] w-[55%] rounded-[1px] bg-fill" />
						<span
							className={`absolute inset-0 transition-[transform,opacity] duration-500 ${device.state === "drive" && tap >= 0 ? "opacity-100" : "opacity-0"}`}
							style={{ transform: `translate(${at.left}%, ${at.top}%)` }}
						>
							<u className="absolute top-0 left-0 size-2.5 rounded-full border-[1.5px] border-accent" />
						</span>
					</span>
				</div>
				<span className="absolute bottom-1 left-1/2 -ml-1.5 h-0.5 w-3 rounded-[1px] bg-hairline" />
			</div>
			<div>{device.name}</div>
			<div>
				{holder ? (
					<b className="font-medium text-accent-text">{holder.agent}</b>
				) : device.state === "booting" ? (
					"booting"
				) : (
					"free"
				)}
			</div>
		</div>
	);
}
