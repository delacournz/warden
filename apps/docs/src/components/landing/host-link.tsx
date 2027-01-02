import type { ReactElement } from "react";
import { ANYWHERE } from "@/lib/landing.data";
import { hostFinal, hostScript, hostStart } from "@/lib/landing.scripts";
import { ExplainerFrame, useExplainer, useScript } from "./explainer";

const BEATS = hostScript();
const STILL = hostFinal();

/**
 * M4, a simulator on another Mac: the laptop's terminal adds `studio` over ssh, sets it up and claims on it with
 * `--host studio`; packets run along the ssh line while the claim is live, and the studio box shows the leased device
 * in `warden view`. Only `--host <name>` commands; `--host auto` and `--remote` are in the rows below it.
 */
export function HostLink(): ReactElement {
	const { frame, reduced, paused, setPaused, halted } = useExplainer();
	const { state } = useScript({
		start: hostStart,
		beats: BEATS,
		still: STILL,
		halted,
		reduced,
		rest: 1600,
	});

	return (
		<ExplainerFrame
			caption={ANYWHERE.caption}
			controls={<span className="font-mono text-[12px] text-ink-2">laptop → ssh → studio</span>}
			frame={frame}
			label={ANYWHERE.label}
			paused={paused}
			reduced={reduced}
			setPaused={setPaused}
		>
			<div className="grid grid-cols-1 items-center gap-7 px-4 py-5 md:grid-cols-[minmax(0,1fr)_120px_minmax(0,1fr)] md:gap-0">
				<Box name={ANYWHERE.laptop.name} note={ANYWHERE.laptop.note}>
					<pre className="min-h-40 overflow-x-auto px-3 py-2.5 font-mono text-[11.5px] text-ink leading-relaxed">
						<code>
							{state.lines.map((line, i) => (
								<span className={`block ${line.startsWith("$") ? "" : "text-ink-2"}`} key={`${i}-${line}`}>
									{line.startsWith("$") ? (
										<>
											<span className="text-accent-text">$</span>
											{line.slice(1)}
										</>
									) : (
										line
									)}
								</span>
							))}
						</code>
					</pre>
				</Box>
				<SshLine running={state.running && !reduced} />
				<Box name={ANYWHERE.studio.name} note={ANYWHERE.studio.note}>
					<div className="flex items-center gap-3.5 p-3">
						<div className="h-[132px] w-[70px] flex-none rounded-xl border-[1.5px] border-ink bg-surface px-1.5 py-4">
							{[0, 1, 2, 3, 4].map((bar) => (
								<i
									className={`mb-1.5 block h-2 rounded-[2px] transition-colors duration-300 ${bar === state.active ? "w-[60%] bg-accent" : "bg-fill"}`}
									key={bar}
								/>
							))}
						</div>
						<div className="font-mono text-[11px] text-ink-2 leading-relaxed">
							{state.viewer.map((line, i) => (
								<span className={`block ${i === 0 && state.lines.length > 3 ? "text-ink" : ""}`} key={line}>
									{line}
								</span>
							))}
						</div>
					</div>
				</Box>
			</div>
		</ExplainerFrame>
	);
}

function Box({ name, note, children }: { name: string; note: string; children: ReactElement }): ReactElement {
	return (
		<div className="min-h-[210px] overflow-hidden rounded-[var(--radius-group)] border border-hairline bg-ground">
			<div className="flex justify-between gap-2 border-hairline border-b px-3 py-2.5 font-mono text-[11px] text-ink-2">
				<span>{name}</span>
				<span>{note}</span>
			</div>
			{children}
		</div>
	);
}

/**
 * The ssh line between the two Macs: dashed, horizontal on desktop and vertical on a phone. While a claim is live two
 * packets ride it, each a full-size track translated across its own length so only `transform` moves.
 */
function SshLine({ running }: { running: boolean }): ReactElement {
	return (
		<div className="relative mx-auto h-7 w-0.5 border-ink-2 border-s-2 border-dashed md:mx-1.5 md:h-0.5 md:w-auto md:border-s-0 md:border-t-2">
			<span className="absolute top-1.5 left-3.5 font-mono text-[11px] text-ink-2 leading-none md:-top-6 md:left-1/2 md:-translate-x-1/2">
				ssh
			</span>
			{running
				? [0, 700].map((delay) => (
						<span
							className="landing-packet absolute inset-0 overflow-visible"
							key={delay}
							style={{ animationDelay: `${delay}ms` }}
						>
							<span className="absolute -top-[5px] -left-[5px] size-2 rounded-[1px] bg-accent md:-top-[5px] md:left-0" />
						</span>
					))
				: null}
		</div>
	);
}
