import { Link } from "@tanstack/react-router";
import type { ReactElement } from "react";
import { InstallCommand } from "@/components/install-command";
import { HERO } from "@/lib/landing.data";
import { githubUrl } from "@/lib/shared";
import { GlitchWord } from "./glitch-word";
import { LeaseFlow } from "./lease-flow";
import { DISPLAY, PAGE, PrimaryLink, SecondaryAnchor } from "./parts";

/**
 * The first screen: the promise (every agent gets its own simulator), one sentence on what warden is, the stack strip
 * (the four jobs one CLI does, each its command), the install command, and the lease flow showing the promise kept.
 */
export function Hero(): ReactElement {
	return (
		<header className={`${PAGE} flex flex-col items-center gap-8 pt-16 text-center sm:pt-24`} data-track-section="hero">
			<a
				className="inline-flex items-center gap-2 rounded-full border border-hairline px-3 py-1 font-mono text-[11px] text-ink-2 transition-colors hover:border-ink hover:text-ink"
				href={githubUrl}
				rel="noreferrer noopener"
				target="_blank"
			>
				<span className="size-1.5 rounded-full bg-accent" />
				{HERO.pill}
			</a>
			<h1 className={`max-w-5xl text-balance text-[clamp(2.6rem,6.4vw,5.4rem)] text-ink leading-[0.95] ${DISPLAY}`}>
				Every <GlitchWord className="accent-voice text-accent">agent</GlitchWord> gets
				<br />
				its own{" "}
				<GlitchWord className="accent-voice text-accent" offset>
					simulator.
				</GlitchWord>
			</h1>
			<p className="max-w-2xl text-balance text-ink-2 text-lg leading-relaxed sm:text-xl">{HERO.lede}</p>

			<div className="flex w-full max-w-4xl flex-col gap-3">
				<p className="font-mono text-[11px] text-ink-2">{HERO.stackLabel}</p>
				<ul className="grid grid-cols-2 overflow-hidden rounded-[var(--radius-group)] border border-hairline bg-surface text-start md:grid-cols-4">
					{HERO.stack.map((job, i) => (
						<li
							className={`border-hairline ${i % 2 === 1 ? "border-s" : ""} ${i >= 2 ? "border-t md:border-t-0" : ""} ${i === 2 ? "md:border-s" : ""}`}
							key={job.job}
						>
							<Link
								className="group flex h-full flex-col gap-2 px-4 py-4 transition-colors hover:bg-fill"
								params={{ _splat: job.href }}
								to="/docs/$"
							>
								<span className="text-ink [font-variation-settings:'wdth'_112,'wght'_620]">{job.job}</span>
								<code className="self-start rounded-[4px] bg-fill px-1.5 py-0.5 font-mono text-[12.5px] text-ink group-hover:bg-ground">
									{job.command}
								</code>
								<span className="text-ink-2 text-sm leading-snug">{job.line}</span>
							</Link>
						</li>
					))}
				</ul>
				<p className="text-ink-2 text-sm">{HERO.stackNote}</p>
			</div>

			<div className="flex w-full max-w-xl flex-col items-center gap-3">
				<InstallCommand className="w-full items-center text-start" setup />
				<p className="text-ink-2 text-sm">{HERO.installNote}</p>
			</div>
			<div className="flex flex-wrap justify-center gap-2">
				<PrimaryLink to={HERO.primary.to}>{HERO.primary.text}</PrimaryLink>
				<SecondaryAnchor href={HERO.secondary.anchor}>{HERO.secondary.text}</SecondaryAnchor>
			</div>

			<div className="mt-6 w-full">
				<LeaseFlow />
			</div>
		</header>
	);
}
