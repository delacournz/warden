import { type KeyboardEvent, type ReactElement, useId, useRef, useState } from "react";
import { QuietVideo } from "@/components/quiet-video";
import { DRIVE } from "@/lib/landing.data";
import { driveFinal, driveScript, driveStart } from "@/lib/landing.scripts";
import { ExplainerFrame, useExplainer, useScript } from "./explainer";

type Tab = keyof typeof DRIVE.tabs;
const TABS = Object.keys(DRIVE.tabs) as Tab[];

const BEATS = driveScript();
const STILL = driveFinal();

/**
 * M2, the drive loop: `DRIVE.sample` types out in a terminal while a phone beside it answers. `snapshot -i` pins `@e1`
 * and `@e2` on the field and the button, `fill` types into the field, `press` taps Add and the todo lands in the list.
 * Tabs swap the terminal for the spec the same checks become, the MCP tools, or a recorded take on a real simulator.
 */
export function DriveLoop(): ReactElement {
	const { frame, reduced, paused, setPaused, halted } = useExplainer();
	const [tab, setTab] = useState<Tab>("term");
	const { state } = useScript({
		start: driveStart,
		beats: BEATS,
		still: STILL,
		halted: halted || tab !== "term",
		reduced,
		rest: 3200,
	});
	const id = useId();
	const buttons = useRef<Array<HTMLButtonElement | null>>([]);

	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
		if (step === 0) return;
		event.preventDefault();
		const next = TABS[(TABS.indexOf(tab) + step + TABS.length) % TABS.length] ?? "term";
		setTab(next);
		buttons.current[TABS.indexOf(next)]?.focus();
	};

	return (
		<ExplainerFrame
			caption={DRIVE.caption}
			controls={
				<div aria-label="Views" className="-my-2 -ms-3 flex flex-wrap" onKeyDown={onKeyDown} role="tablist">
					{TABS.map((key, i) => (
						<button
							aria-controls={`${id}-${key}`}
							aria-selected={tab === key}
							className="border-hairline border-e px-4 py-3.5 font-mono text-[12px] text-ink-2 transition-colors hover:text-ink aria-selected:bg-fill aria-selected:text-ink"
							id={`${id}-tab-${key}`}
							key={key}
							onClick={() => setTab(key)}
							ref={(el) => {
								buttons.current[i] = el;
							}}
							role="tab"
							tabIndex={tab === key ? 0 : -1}
							type="button"
						>
							{DRIVE.tabs[key]}
						</button>
					))}
				</div>
			}
			frame={frame}
			label={DRIVE.label}
			paused={paused}
			reduced={reduced || tab !== "term"}
			setPaused={setPaused}
			stage={false}
		>
			<div aria-labelledby={`${id}-tab-${tab}`} id={`${id}-${tab}`} role="tabpanel">
				{tab === "term" ? (
					<div
						aria-label={DRIVE.label}
						className="grid grid-cols-1 md:grid-cols-[minmax(0,1.3fr)_minmax(0,0.7fr)]"
						role="img"
					>
						<pre className="min-h-[220px] overflow-x-auto border-hairline border-b p-4 font-mono text-[12px] text-ink leading-relaxed md:min-h-[300px] md:border-e md:border-b-0">
							<code>
								{state.lines.map((line, i) => (
									<span
										className={`block ${line.kind === "comment" ? "text-ink-2" : line.kind === "output" ? "text-ink-2" : ""}`}
										key={`${i}-${line.text}`}
									>
										{line.kind === "prompt" ? (
											<>
												<span className="text-accent-text">$</span>
												{line.text.slice(1)}
											</>
										) : (
											line.text
										)}
									</span>
								))}
							</code>
						</pre>
						<TodoPhone field={state.field} highlight={state.highlight} refs={state.refs} todos={state.todos} />
					</div>
				) : tab === "clip" ? (
					<QuietVideo className="w-full" label={DRIVE.clip.label} src={DRIVE.clip.src} />
				) : (
					<pre className="min-h-[300px] overflow-x-auto p-4 font-mono text-[12px] text-ink leading-relaxed">
						<code>
							{(tab === "spec" ? DRIVE.spec.code : DRIVE.mcp).split("\n").map((line, i) => (
								<span
									className={`block ${line.startsWith("#") || line.startsWith("//") ? "text-ink-2" : ""}`}
									key={`${i}-${line}`}
								>
									{line || " "}
								</span>
							))}
						</code>
					</pre>
				)}
			</div>
		</ExplainerFrame>
	);
}

/** The phone the terminal drives: a todo screen whose field and button carry their refs once a snapshot reads them. */
function TodoPhone({
	field,
	highlight,
	refs,
	todos,
}: {
	field: string;
	highlight: "field" | "button" | null;
	refs: boolean;
	todos: readonly string[];
}): ReactElement {
	const ring = "outline outline-2 outline-accent outline-offset-2";
	return (
		<div className="flex items-center justify-center p-5">
			<div className="relative h-[340px] w-[180px] rounded-[30px] border-2 border-ink bg-surface px-3 pt-8">
				<div className="mb-2.5 font-semibold text-[15px] text-ink [font-variation-settings:'wdth'_110,'wght'_700]">
					{DRIVE.phone.title}
				</div>
				<div
					className={`relative mb-1.5 rounded-[var(--radius-group)] border border-hairline px-2 py-1.5 text-[12px] text-ink-2 transition-[outline-color] ${highlight === "field" ? ring : ""}`}
				>
					{field}
					<RefBadge on={refs} text="@e1" />
				</div>
				<div
					className={`relative mb-1.5 rounded-[var(--radius-group)] bg-ink px-2 py-1.5 text-center text-[12px] text-ground ${highlight === "button" ? ring : ""}`}
				>
					{DRIVE.phone.button}
					<RefBadge on={refs} text="@e2" />
				</div>
				{todos.map((todo) => (
					<div
						className="mb-1.5 flex landing-enter items-center gap-1.5 rounded-[var(--radius-group)] border border-hairline px-2 py-1.5 text-[12px] text-ink"
						key={todo}
					>
						<span className="size-2.5 rounded-[3px] border border-ink-2" />
						{todo}
					</div>
				))}
			</div>
		</div>
	);
}

function RefBadge({ on, text }: { on: boolean; text: string }): ReactElement {
	return (
		<span
			className={`absolute -top-2.5 -right-1.5 rounded-[3px] bg-accent px-1 py-0.5 font-medium font-mono text-[9px] text-accent-ink leading-none transition-opacity duration-200 ${on ? "opacity-100" : "opacity-0"}`}
		>
			{text}
		</span>
	);
}
