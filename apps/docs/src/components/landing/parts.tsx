import { Link } from "@tanstack/react-router";
import type { ReactElement, ReactNode } from "react";
import { RichText } from "@/components/rich-text";
import type { Claim, DocsLink } from "@/lib/landing.data";

export const PAGE = "mx-auto w-full max-w-6xl px-4 sm:px-6";

/** The one display voice: Mona Sans at full width and heavy weight. */
export const DISPLAY = "tracking-[-0.035em] [font-variation-settings:'wdth'_125,'wght'_800]";

/** `accent-voice` zeroes line height to sit inline; as its own balanced line it takes the heading's back. */
const ACCENT_BLOCK = { lineHeight: "inherit" } as const;

/** A display heading whose tail drops into the accent voice on its own, balanced line. */
export function DisplayTitle({ title, accent }: { title: string; accent: string }): ReactElement {
	return (
		<>
			{title}
			<span className="accent-voice block text-balance text-accent" style={ACCENT_BLOCK}>
				{accent}
			</span>
		</>
	);
}

/**
 * A numbered section: `01 · anywhere` in mono (the sequence is the page's story, claim to compare), a display heading
 * with its tail in the accent voice, one sentence, then the content. `id` makes it a link target.
 */
export function Section({
	id,
	n,
	name,
	title,
	accent,
	lede,
	children,
	className,
}: {
	id: string;
	n: string;
	name: string;
	title: string;
	accent: string;
	lede: string;
	children: ReactNode;
	className?: string;
}): ReactElement {
	return (
		<section
			aria-labelledby={`${id}-title`}
			className={`${PAGE} flex scroll-mt-20 flex-col gap-11 ${className ?? "pt-28 sm:pt-36"}`}
			id={id}
		>
			<div className="mx-auto flex max-w-3xl flex-col items-center gap-4 text-center">
				<span className="font-mono text-[12px] text-accent-text">
					{n} · {name}
				</span>
				<h2
					className={`text-balance text-[clamp(2.2rem,4.6vw,3.6rem)] text-ink leading-[0.98] ${DISPLAY}`}
					id={`${id}-title`}
				>
					<DisplayTitle accent={accent} title={title} />
				</h2>
				<p className="max-w-2xl text-balance text-ink-2 text-lg leading-relaxed">
					<RichText text={lede} />
				</p>
			</div>
			{children}
		</section>
	);
}

/** A short list of points on hairlines. */
export function Points({ points, muted }: { points: readonly string[]; muted?: string }): ReactElement {
	return (
		<ul className="flex flex-col border-hairline border-t">
			{points.map((point) => (
				<li className="border-hairline border-b py-2.5 text-ink leading-relaxed" key={point}>
					<RichText text={point} />
				</li>
			))}
			{muted ? (
				<li className="border-hairline border-b py-2.5 text-ink-2 leading-relaxed">
					<RichText text={muted} />
				</li>
			) : null}
		</ul>
	);
}

/** The docs page that says more, as a mono link with an arrow. */
export function MoreLink({ link }: { link: DocsLink }): ReactElement {
	return (
		<Link
			className="self-start font-mono text-ink text-xs underline decoration-ink-2 underline-offset-4 hover:decoration-accent"
			params={{ _splat: link.to }}
			to="/docs/$"
		>
			{link.text} →
		</Link>
	);
}

/**
 * Mechanism rows on hairlines: the command as a chip on the left, a title that links to its docs page and one or two
 * sentences on the right. Two columns of rows from `md`.
 */
export function Rows({ rows }: { rows: readonly Claim[] }): ReactElement {
	return (
		<ul className="grid grid-cols-1 gap-x-12 border-hairline border-t md:grid-cols-2">
			{rows.map((row) => (
				<li
					className="grid grid-cols-1 gap-2 border-hairline border-b py-5 sm:grid-cols-[10.5rem_minmax(0,1fr)] sm:gap-5"
					key={row.title}
				>
					<span className="self-start justify-self-start rounded-[4px] bg-fill px-1.5 py-0.5 font-mono text-[11.5px] text-ink-2">
						{row.command}
					</span>
					<div className="flex flex-col gap-1.5">
						<Link
							className="self-start text-ink text-lg leading-tight tracking-[-0.015em] [font-variation-settings:'wdth'_115,'wght'_680] hover:text-accent-text"
							params={{ _splat: row.href }}
							to="/docs/$"
						>
							{row.title}
						</Link>
						<p className="text-ink-2 leading-relaxed">
							<RichText text={row.body} />
						</p>
					</div>
				</li>
			))}
		</ul>
	);
}

/** A code or terminal sample on a sheet, its file or tool named in a mono tab; `#` lines read as comments. */
export function Terminal({ code, label }: { code: string; label: string }): ReactElement {
	return (
		<figure className="flex flex-col overflow-hidden rounded-[var(--radius-group)] border border-hairline bg-surface">
			<figcaption className="flex items-center gap-2 border-hairline border-b px-4 py-2.5 font-mono text-[11px] text-ink-2">
				<span aria-hidden="true" className="flex gap-1.5">
					<span className="size-2.5 rounded-full bg-fill" />
					<span className="size-2.5 rounded-full bg-fill" />
					<span className="size-2.5 rounded-full bg-fill" />
				</span>
				<span className="ms-2">{label}</span>
			</figcaption>
			<pre className="overflow-x-auto p-5 font-mono text-[12.5px] text-ink leading-relaxed">
				<code>
					{code.split("\n").map((line, i) => (
						<span className={`block ${line.startsWith("#") ? "text-ink-2" : ""}`} key={`${i}-${line}`}>
							{line || " "}
						</span>
					))}
				</code>
			</pre>
		</figure>
	);
}

const BUTTON = "inline-flex items-center rounded-full px-5 py-2.5 text-sm transition-colors";

export function PrimaryLink({ to, children }: { to: string; children: ReactNode }): ReactElement {
	return (
		<Link
			className={`${BUTTON} bg-ink text-ground [font-variation-settings:'wdth'_110,'wght'_600] hover:bg-accent hover:text-accent-ink`}
			params={{ _splat: to }}
			to="/docs/$"
		>
			{children}
		</Link>
	);
}

export function SecondaryLink({ to, children }: { to: string; children: ReactNode }): ReactElement {
	return (
		<Link
			className={`${BUTTON} border border-hairline text-ink [font-variation-settings:'wdth'_110,'wght'_520] hover:border-ink`}
			params={{ _splat: to }}
			to="/docs/$"
		>
			{children}
		</Link>
	);
}

export function SecondaryAnchor({ href, children }: { href: string; children: ReactNode }): ReactElement {
	return (
		<a
			className={`${BUTTON} border border-hairline text-ink [font-variation-settings:'wdth'_110,'wght'_520] hover:border-ink`}
			href={href}
		>
			{children}
		</a>
	);
}
