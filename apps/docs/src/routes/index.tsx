import { createFileRoute, Link } from "@tanstack/react-router";
import { HomeLayout } from "fumadocs-ui/layouts/home";
import type { ReactElement, ReactNode, SyntheticEvent } from "react";
import { CopyBlock } from "@/components/copy-block";
import { InstallCommand } from "@/components/install-command";
import { ClipTabs } from "@/components/landing/clip-tabs";
import { ComingTag, Compare } from "@/components/landing/compare";
import { DriveLoop } from "@/components/landing/drive-loop";
import { FeatureMedia } from "@/components/landing/feature-media";
import { Hero } from "@/components/landing/hero";
import { HostLink } from "@/components/landing/host-link";
import { LazerLogo } from "@/components/landing/lazer-logo";
import { ParallelRace } from "@/components/landing/parallel-race";
import {
	DISPLAY,
	DisplayTitle,
	MoreLink,
	PAGE,
	Points,
	PrimaryLink,
	Rows,
	SecondaryLink,
	Section,
	Terminal,
} from "@/components/landing/parts";
import { RichText } from "@/components/rich-text";
import { WardenIcon } from "@/components/warden-icon";
import {
	ANYWHERE,
	CLAIM,
	CLOSING,
	COMPARE,
	DRIVE,
	FAQ,
	FIRST_PROMPT,
	KEEP,
	LOGOS,
	PARALLEL,
	REACH,
	VERIFY,
	WORKS_WITH,
} from "@/lib/landing.data";
import { baseOptions } from "@/lib/layout.shared";
import { canonicalLink, landingJsonLd, landingTitle } from "@/lib/seo";
import { githubUrl, metaDescription, pricingRoute, privacyRoute, termsRoute } from "@/lib/shared";
import { ANALYTICS } from "@/lib/usage/config";
import { CONSENT_OPEN_EVENT } from "@/lib/usage/consent";
import { track } from "@/lib/usage/track";

export const Route = createFileRoute("/")({
	component: Home,
	head: () => ({
		meta: [
			{ title: landingTitle },
			{ name: "description", content: metaDescription },
			{ property: "og:title", content: landingTitle },
			{ name: "twitter:title", content: landingTitle },
			{ property: "og:url", content: canonicalLink("/").href },
		],
		links: [canonicalLink("/")],
		scripts: [{ type: "application/ld+json", children: JSON.stringify(landingJsonLd(FAQ.items)) }],
	}),
});

const BASE = baseOptions();

/** The landing's one header action. Its colours are forced because the nav paints its own link colour over them. */
function GetStarted({ className }: { className?: string }) {
	return (
		<Link
			className={`inline-flex shrink-0 items-center whitespace-nowrap rounded-full bg-ink px-3.5 py-1.5 text-ground! text-sm [font-variation-settings:'wdth'_110,'wght'_600] hover:bg-accent hover:text-accent-ink! ${className ?? ""}`}
			params={{ _splat: "getting-started/quickstart" }}
			to="/docs/$"
		>
			Get started
		</Link>
	);
}

/** The docs nav plus Get started, ordered last in the bar at every width: after GitHub from `lg`, after the menu toggle below it (Fumadocs folds secondary links into the menu on a phone, and renders custom links outside an `li`). */
const LAYOUT = {
	...BASE,
	nav: { ...BASE.nav, children: <GetStarted className="order-last ms-1.5 lg:ms-3" /> },
} satisfies ReturnType<typeof baseOptions>;

/**
 * The landing, told around one promise: every agent gets its own simulator, and one CLI does the four jobs that used
 * to take four tools. The hero (stack strip, install, the lease flow), then 01 anywhere (a simulator on another Mac),
 * the company that uses it and the agents it works with, 02 claim, 03 drive, 04 verify, 05 keep, 06 run in parallel,
 * 07 compare (the one section that names other tools), 08 its own reach, the first prompt, the FAQ and a closing
 * install. Every claim is data in `landing.data.ts`, held to the code by `landing.test.ts`; the four explainers are
 * HTML, played from `landing.scripts.ts`.
 */
function Home(): ReactElement {
	return (
		<HomeLayout {...LAYOUT} className="bg-ground">
			<main className="flex flex-1 flex-col pb-24">
				<Hero />

				<Section {...ANYWHERE} className="pt-24 sm:pt-28" id="anywhere">
					<HostLink />
					<div className="grid grid-cols-1 gap-8 lg:grid-cols-2 lg:gap-16">
						<Points muted={ANYWHERE.limits} points={ANYWHERE.points} />
						<div className="flex flex-col gap-5">
							<ul className="flex flex-col border-hairline border-t">
								{ANYWHERE.coming.map((claim) => (
									<li
										className="flex flex-wrap items-center gap-2 border-hairline border-b py-2.5 text-ink-2 leading-relaxed"
										key={claim.proof.command}
									>
										<RichText text={claim.text} />
										<ComingTag />
									</li>
								))}
							</ul>
							<MoreLink link={ANYWHERE.link} />
						</div>
					</div>
				</Section>

				<section className={`${PAGE} flex flex-col items-center gap-6 pt-20 text-center`} data-track-section="used-by">
					<p className="font-mono text-[11px] text-ink-2 uppercase tracking-[0.18em]">{LOGOS.label}</p>
					<ul className="flex flex-wrap items-center justify-center gap-x-12 gap-y-6">
						{LOGOS.companies.map((company) => (
							<li key={company.name}>
								<a
									className="block text-ink opacity-70 transition-opacity hover:opacity-100"
									href={company.url}
									rel="noreferrer noopener"
									target="_blank"
								>
									<LazerLogo className="h-7 w-auto" />
								</a>
							</li>
						))}
					</ul>
				</section>

				<section
					className={`${PAGE} flex flex-col items-center gap-10 pt-24 text-center`}
					data-track-section="works-with"
				>
					<h2 className={`text-[1.8rem] text-ink leading-none sm:text-[2.2rem] ${DISPLAY}`}>{WORKS_WITH.title}</h2>
					<ul className="grid w-full max-w-4xl grid-cols-4 gap-y-8 sm:grid-cols-8">
						{WORKS_WITH.agents.map((agent) => (
							<li className="group flex flex-col items-center gap-3" key={agent.name}>
								<img
									alt=""
									className="size-9 opacity-85 transition-opacity group-hover:opacity-100 dark:invert"
									height={36}
									src={`/agents/${agent.mark}.svg`}
									width={36}
								/>
								<span className="font-mono text-[11px] text-ink-2 leading-tight">
									{agent.name}
									{agent.hook ? <span className="block text-accent-text">+hook</span> : null}
								</span>
							</li>
						))}
					</ul>
					<p className="max-w-xl text-ink-2 text-sm leading-relaxed">{WORKS_WITH.note}</p>
				</section>

				<Section {...CLAIM} id="claim">
					<LeaseBoard />
					<Rows rows={CLAIM.rows} />
					<MoreLink link={CLAIM.link} />
				</Section>

				<Section {...DRIVE} id="drive">
					<DriveLoop />
					<div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-end">
						<Points points={DRIVE.points} />
						<MoreLink link={DRIVE.link} />
					</div>
				</Section>

				<Section {...VERIFY} id="verify">
					<ClipTabs clips={VERIFY.clips} />
					<Rows rows={[VERIFY.perf]} />
				</Section>

				<Section {...KEEP} id="keep">
					<div className="grid grid-cols-1 gap-8 lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)] lg:gap-12">
						<div className="min-w-0">
							<FeatureMedia clip={KEEP.clip} sample={<Terminal code={KEEP.sample} label={KEEP.sampleLabel} />} />
						</div>
						<div className="flex flex-col gap-5">
							<Points points={KEEP.points} />
							<MoreLink link={KEEP.link} />
						</div>
					</div>
				</Section>

				<Section {...PARALLEL} id="parallel">
					<ParallelRace />
					<div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-end">
						<Points points={PARALLEL.points} />
						<MoreLink link={PARALLEL.link} />
					</div>
				</Section>

				<Section {...COMPARE} id="compare">
					<Compare />
				</Section>

				<Section {...REACH} id="reach">
					<Rows rows={REACH.rows} />
				</Section>

				<section
					className={`${PAGE} flex flex-col items-center gap-10 pt-28 text-center sm:pt-36`}
					data-track-section="first-prompt"
				>
					<div className="flex max-w-3xl flex-col items-center gap-4">
						<h2 className={`text-balance text-[clamp(1.8rem,3.6vw,2.6rem)] text-ink leading-[1.02] ${DISPLAY}`}>
							{FIRST_PROMPT.title}
						</h2>
						<p className="max-w-2xl text-balance text-ink-2 text-lg leading-relaxed">{FIRST_PROMPT.lede}</p>
					</div>
					<div className="mx-auto grid w-full max-w-4xl grid-cols-1 gap-4 text-start">
						<CopyBlock id="landing-first-prompt" label="prompt" text={FIRST_PROMPT.prompt} />
						<div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
							<AgentLink href="/llms.txt" note="every docs page, indexed">
								/llms.txt
							</AgentLink>
							<AgentLink href="/llms-full.txt" note="the whole docs in one file">
								/llms-full.txt
							</AgentLink>
							<AgentLink href="/docs/getting-started/quickstart.md" note="any page, append .md">
								/docs/getting-started/quickstart.md
							</AgentLink>
						</div>
					</div>
				</section>

				<section className={`${PAGE} flex flex-col items-center gap-10 pt-28 sm:pt-36`} data-track-section="faq">
					<div className="flex flex-col items-center gap-4 text-center">
						<h2 className={`text-[clamp(2.2rem,4.6vw,3.6rem)] text-ink leading-[0.98] ${DISPLAY}`}>{FAQ.title}</h2>
						<p className="text-ink-2 text-lg leading-relaxed">{FAQ.lede}</p>
					</div>
					<div className="faq mx-auto flex w-full max-w-3xl flex-col border-hairline border-t text-start">
						{FAQ.items.map((item) => (
							<Faq key={item.q} q={item.q}>
								<RichText text={item.a} />
							</Faq>
						))}
					</div>
				</section>

				<section className={`${PAGE} pt-28 sm:pt-36`} data-track-section="closing">
					<div className="flex flex-col items-center gap-8 rounded-[var(--radius-group)] border border-hairline bg-surface px-6 py-16 text-center sm:py-20">
						<h2 className={`max-w-3xl text-balance text-[clamp(2.2rem,5vw,4rem)] text-ink leading-[0.95] ${DISPLAY}`}>
							<DisplayTitle accent={CLOSING.accent} title={CLOSING.title} />
						</h2>
						<div className="flex w-full max-w-xl flex-col items-center gap-4">
							<InstallCommand className="w-full items-center text-start" setup />
							<div className="flex flex-wrap justify-center gap-2">
								<PrimaryLink to="getting-started/quickstart">Read the quickstart</PrimaryLink>
								<SecondaryLink to="reference/cli">CLI reference</SecondaryLink>
							</div>
						</div>
					</div>
				</section>
			</main>
			<footer className="border-hairline border-t">
				<div className={`${PAGE} flex flex-wrap items-center gap-x-6 gap-y-2 py-8 font-mono text-[11px] text-ink-2`}>
					<span className="inline-flex items-center gap-2 font-sans font-semibold text-ink text-sm">
						<WardenIcon size={18} />
						warden
					</span>
					<Link className="hover:text-ink" params={{ _splat: "getting-started" }} to="/docs/$">
						docs
					</Link>
					<Link className="hover:text-ink" params={{ _splat: "reference/cli" }} to="/docs/$">
						cli
					</Link>
					<a className="hover:text-ink" href="/llms.txt">
						llms.txt
					</a>
					<a className="hover:text-ink" href={githubUrl} rel="noreferrer noopener" target="_blank">
						github
					</a>
					<Link className="hover:text-ink" to={pricingRoute}>
						pricing
					</Link>
					<Link className="hover:text-ink" to={termsRoute}>
						terms
					</Link>
					<Link className="hover:text-ink" to={privacyRoute}>
						privacy
					</Link>
					{ANALYTICS.posthog.kind === "on" ? (
						<button
							className="hover:text-ink"
							onClick={() => window.dispatchEvent(new Event(CONSENT_OPEN_EVENT))}
							type="button"
						>
							cookie settings
						</button>
					) : null}
					<a className="hover:text-ink sm:ms-auto" href="https://delacour.co.nz" rel="noopener" target="_blank">
						built by Delacour · MIT
					</a>
				</div>
			</footer>
		</HomeLayout>
	);
}

const BOARD_COLUMNS = "sm:grid sm:grid-cols-[1.1fr_1.3fr_1.1fr_0.6fr_1.1fr] sm:items-center sm:gap-6";

/**
 * Five agents on one Mac and what each one holds: a device, a Metro port and a build. A leased row carries the lamp
 * from the warden mark; the queued row is a hollow ring in Ink 2. Below `sm` each row folds to two lines, agent and
 * worktree over device, port and build.
 */
function LeaseBoard(): ReactElement {
	return (
		<figure className="flex flex-col overflow-hidden rounded-[var(--radius-group)] border border-hairline bg-surface">
			<div
				aria-hidden="true"
				className={`hidden border-hairline border-b px-6 py-2.5 font-mono text-[11px] text-ink-2 ${BOARD_COLUMNS}`}
			>
				<span className="ps-5">agent</span>
				<span>worktree</span>
				<span>device</span>
				<span>metro</span>
				<span>build</span>
			</div>
			<ul className="flex flex-col">
				{CLAIM.board.map((row) => {
					const queued = row.state === "queued";
					return (
						<li
							className={`flex flex-col gap-1.5 border-hairline border-b px-4 py-4 last:border-b-0 sm:px-6 ${BOARD_COLUMNS} ${queued ? "text-ink-2" : "text-ink"}`}
							key={row.agent}
						>
							<span className="flex items-center gap-3 [font-variation-settings:'wdth'_112,'wght'_620]">
								<span
									className={`size-2 shrink-0 rounded-full ${queued ? "border border-ink-2" : "bg-accent"}`}
									title={row.state}
								/>
								{row.agent}
								<span className="sr-only">{queued ? ", queued" : ", leased"}</span>
							</span>
							<span className="ps-5 font-mono text-[12.5px] sm:ps-0">{row.worktree}</span>
							<span className="flex flex-wrap gap-x-3 ps-5 text-ink-2 text-sm sm:contents">
								<span className={queued ? "" : "sm:text-ink"}>{row.device}</span>
								<span className={`font-mono text-[12.5px] tabular-nums ${queued ? "hidden sm:inline" : ""}`}>
									{row.port}
								</span>
								<span className={`font-mono text-[12.5px] tabular-nums ${queued ? "hidden sm:inline" : ""}`}>
									{row.build}
								</span>
							</span>
						</li>
					);
				})}
			</ul>
			<figcaption className="border-hairline border-t px-4 py-3 font-mono text-[11px] text-ink-2 leading-relaxed sm:px-6">
				{CLAIM.caption}
			</figcaption>
		</figure>
	);
}

/** One question; opening it is tracked by the question, since which ones get read is what the FAQ is for. */
function Faq({ q, children }: { q: string; children: ReactNode }): ReactElement {
	const onToggle = (event: SyntheticEvent<HTMLDetailsElement>) => {
		if (event.currentTarget.open) track({ name: "faq", question: q });
	};
	return (
		<details className="group border-hairline border-b" onToggle={onToggle}>
			<summary className="flex cursor-pointer items-center justify-between gap-6 py-5 text-ink text-lg [font-variation-settings:'wdth'_112,'wght'_600] hover:text-accent-text">
				{q}
				<svg aria-hidden="true" className="size-4 shrink-0" fill="none" viewBox="0 0 16 16">
					<path d="M2 8h12" stroke="currentColor" strokeWidth="1.5" />
					<path className="faq-plus-v" d="M8 2v12" stroke="currentColor" strokeWidth="1.5" />
				</svg>
			</summary>
			<p className="max-w-[68ch] pb-6 text-ink-2 leading-relaxed">{children}</p>
		</details>
	);
}

function AgentLink({ href, note, children }: { href: string; note: string; children: ReactNode }): ReactElement {
	return (
		<a
			className="flex flex-col gap-1 rounded-[var(--radius-group)] border border-hairline bg-surface p-4 transition-colors hover:border-ink"
			href={href}
		>
			<span className="font-mono text-ink text-xs">{children}</span>
			<span className="text-ink-2 text-sm">{note}</span>
		</a>
	);
}
