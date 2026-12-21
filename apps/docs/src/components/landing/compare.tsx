import { Link } from "@tanstack/react-router";
import type { ReactElement } from "react";
import { RichText } from "@/components/rich-text";
import { COMPARE, type ToolCell, type WardenCell } from "@/lib/landing.data";

type MarkKind = "has" | "partial" | "not-stated" | "missing" | "coming";

const MARK_LABEL: Record<MarkKind, string> = {
	has: "stated",
	partial: "stated, with a limit",
	"not-stated": "not found on its site",
	missing: "missing",
	coming: "coming, not shipped yet",
};

/** A region that scrolls sideways must take keyboard focus so it can be scrolled without a mouse (WCAG 2.1.1). */
const SCROLL_REGION = { tabIndex: 0 } as const;

/**
 * Section 07: the one place the page names other tools. Each cell is what that tool's own site says, linked to the
 * page that says it; a cell with nothing found reads "not found on its site", never "doesn't". warden's column sits on Fill with
 * its gaps and coming rows in the same table, then the bench (warden's losses beside its wins) and a note on Detox
 * and Maestro. Marks are drawn, each with a text label, so meaning never rests on a glyph or a colour. On a phone the
 * table scrolls inside its sheet with the capability column pinned.
 */
export function Compare(): ReactElement {
	const max = Math.max(...COMPARE.bench.bars.map((bar) => bar.seconds));
	return (
		<div className="flex flex-col gap-6">
			<div className="overflow-hidden rounded-[var(--radius-group)] border border-hairline bg-surface">
				<section
					aria-label="Capability comparison (scrolls sideways)"
					className="relative overflow-x-auto focus-visible:outline-2 focus-visible:outline-accent"
					{...SCROLL_REGION}
				>
					<table className="w-full min-w-[1040px] border-collapse text-start text-[0.88rem]">
						<thead>
							<tr className="border-hairline border-b font-mono text-[11px] text-ink-2">
								<th className="sticky left-0 z-[1] bg-surface px-3 py-3 text-start font-normal" scope="col">
									capability
								</th>
								{COMPARE.tools.map((tool) => (
									<th className="px-3 py-3 text-start font-normal" key={tool.id} scope="col">
										<a
											className="underline decoration-hairline underline-offset-4 hover:text-ink hover:decoration-accent"
											href={tool.site}
											rel="noreferrer noopener"
											target="_blank"
										>
											{tool.name}
										</a>
									</th>
								))}
								<th className="bg-fill px-3 py-3 text-start font-medium text-ink" scope="col">
									warden
								</th>
							</tr>
						</thead>
						<tbody>
							{COMPARE.rows.map((row) => (
								<tr className="border-hairline border-b last:border-b-0" key={row.capability}>
									<th
										className="sticky left-0 z-[1] w-[9.5em] min-w-[9.5em] bg-surface sm:w-auto sm:min-w-[13em] px-3 py-2.5 text-start align-top font-semibold text-ink [font-variation-settings:'wght'_560]"
										scope="row"
									>
										{row.capability}
									</th>
									{COMPARE.tools.map((tool) => (
										<td className="px-3 py-2.5 align-top" key={tool.id}>
											<ToolCellView cell={row.cells[tool.id]} />
										</td>
									))}
									<td className="bg-fill px-3 py-2.5 align-top">
										<WardenCellView cell={row.warden} />
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</section>
				<Legend />
			</div>

			<div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
				<figure className="flex flex-col gap-3 rounded-[var(--radius-group)] border border-hairline bg-surface p-5">
					<figcaption className="flex flex-col gap-1">
						<span className="text-ink [font-variation-settings:'wdth'_112,'wght'_620]">{COMPARE.bench.title}</span>
						<span className="font-mono text-[11px] text-ink-2 leading-relaxed">
							<RichText text={COMPARE.bench.caption} />
						</span>
					</figcaption>
					<ul className="flex flex-col gap-2.5 pt-1">
						{COMPARE.bench.bars.map((bar) => (
							<li className="flex flex-col gap-1" key={bar.key}>
								<div className="grid grid-cols-[7.5em_minmax(0,1fr)_4.5em] items-center gap-2.5 font-mono text-[11px] leading-none">
									<span className={bar.key === "warden" ? "text-ink" : "text-ink-2"}>{bar.tool}</span>
									<span className="h-3.5 overflow-hidden rounded-[3px] bg-fill">
										<span
											className={`block h-full origin-left rounded-[3px] ${bar.key === "warden" ? "bg-accent" : "bg-ink"}`}
											style={{ transform: `scaleX(${bar.seconds / max})` }}
										/>
									</span>
									<span className="text-end font-medium text-ink tabular-nums">{bar.seconds} s</span>
								</div>
								<span className="ps-[calc(7.5em+0.625rem)] font-mono text-[10.5px] text-ink-2">{bar.note}</span>
							</li>
						))}
					</ul>
					<p className="border-hairline border-t pt-3 text-ink text-sm leading-relaxed">
						<RichText text={COMPARE.bench.losses} />
					</p>
					<Link
						className="self-start font-mono text-ink text-xs underline decoration-ink-2 underline-offset-4 hover:decoration-accent"
						params={{ _splat: COMPARE.bench.link.to }}
						to="/docs/$"
					>
						{COMPARE.bench.link.text} →
					</Link>
				</figure>

				<div className="flex flex-col gap-4 rounded-[var(--radius-group)] border border-hairline bg-surface p-5">
					<h3 className="text-ink [font-variation-settings:'wdth'_112,'wght'_620]">Where warden falls short</h3>
					<ul className="flex flex-col border-hairline border-t">
						{COMPARE.gaps.map((gap) => (
							<li className="border-hairline border-b py-2 text-ink-2 text-sm leading-relaxed" key={gap.id}>
								<RichText text={gap.text} />
							</li>
						))}
					</ul>
				</div>
			</div>

			<div className="flex flex-col gap-3 text-ink-2 text-sm leading-relaxed">
				<p className="max-w-[72ch]">
					<RichText text={COMPARE.footnote} />
				</p>
				<a
					className="self-start font-mono text-ink text-xs underline decoration-ink-2 underline-offset-4 hover:decoration-accent"
					href={COMPARE.issue.url}
					rel="noreferrer noopener"
					target="_blank"
				>
					{COMPARE.issue.text} →
				</a>
			</div>
		</div>
	);
}

/** Another tool's cell: its mark, and what its site says as a link to that page. */
function ToolCellView({ cell }: { cell: ToolCell }): ReactElement {
	if (cell.kind === "not-stated") {
		return (
			<span className="inline-flex items-center gap-1.5 text-ink-2">
				<Mark kind="not-stated" />
			</span>
		);
	}
	return (
		<span className="flex items-start gap-1.5">
			<Mark kind={cell.mark} />
			<a
				className="text-ink underline decoration-hairline underline-offset-4 hover:decoration-accent"
				href={cell.url}
				rel="noreferrer noopener"
				target="_blank"
			>
				<RichText text={cell.text} />
			</a>
		</span>
	);
}

/** warden's cell: shipped rows link to their docs page; a gap reads as missing; a coming row carries the tag. */
function WardenCellView({ cell }: { cell: WardenCell }): ReactElement {
	if (cell.mark === "missing") {
		return (
			<span className="flex items-start gap-1.5 text-ink-2">
				<Mark kind="missing" />
				<RichText text={cell.text} />
			</span>
		);
	}
	if (cell.mark === "coming") {
		return (
			<span className="flex flex-wrap items-start gap-1.5 text-ink">
				<Mark kind="coming" />
				<RichText text={cell.text} />
				<ComingTag />
			</span>
		);
	}
	return (
		<span className="flex items-start gap-1.5 text-ink">
			<Mark kind={cell.mark} />
			<Link
				className="underline decoration-ink-2 underline-offset-4 hover:decoration-accent"
				params={{ _splat: cell.href }}
				to="/docs/$"
			>
				<RichText text={cell.text} />
			</Link>
		</span>
	);
}

/** The small mono tag on every claim that hasn't shipped. */
export function ComingTag(): ReactElement {
	return (
		<span className="inline-flex items-center rounded-full border border-accent-text px-1.5 py-px font-mono text-[10.5px] text-accent-text leading-tight">
			coming
		</span>
	);
}

/**
 * A matrix mark, drawn at 14px in one 1.5 stroke: a tick (stated), a half-filled ring (stated with a limit), a dot
 * (not found on its site), a dash (missing in warden), a clock (coming). Each carries its meaning as hidden text.
 */
function Mark({ kind }: { kind: MarkKind }): ReactElement {
	const shape = {
		has: <path d="M3 7.5l2.6 2.6L11.2 4.4" />,
		partial: (
			<>
				<circle cx="7" cy="7" r="4.6" />
				<path d="M7 2.4a4.6 4.6 0 0 1 0 9.2z" fill="currentColor" stroke="none" />
			</>
		),
		"not-stated": <circle cx="7" cy="7" fill="currentColor" r="1.4" stroke="none" />,
		missing: <path d="M3.5 7h7" />,
		coming: (
			<>
				<circle cx="7" cy="7" r="4.6" />
				<path d="M7 4.4V7l1.8 1.2" />
			</>
		),
	}[kind];
	return (
		<>
			<svg
				aria-hidden="true"
				className={`mt-[0.2em] size-3.5 flex-none ${kind === "coming" ? "text-accent-text" : kind === "not-stated" || kind === "missing" ? "text-ink-2" : "text-ink"}`}
				fill="none"
				stroke="currentColor"
				strokeLinecap="round"
				strokeLinejoin="round"
				strokeWidth={1.5}
				viewBox="0 0 14 14"
			>
				{shape}
			</svg>
			<span className="sr-only">{MARK_LABEL[kind]}</span>
		</>
	);
}

function Legend(): ReactElement {
	const items: readonly MarkKind[] = ["has", "partial", "not-stated", "missing", "coming"];
	return (
		<div className="flex flex-wrap gap-x-5 gap-y-2 border-hairline border-t px-3 py-3 font-mono text-[11px] text-ink-2">
			{items.map((kind) => (
				<span className="inline-flex items-center gap-1.5" key={kind}>
					<Mark kind={kind} />
					<span aria-hidden="true">{kind === "missing" ? "missing in warden" : MARK_LABEL[kind]}</span>
				</span>
			))}
			<span className="sm:ms-auto">checked on {COMPARE.asOf}</span>
		</div>
	);
}
