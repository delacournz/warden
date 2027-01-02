import {
	BOARD_COPY,
	CLOSING,
	type Claim,
	DEVICE_CONTROL,
	FAQ,
	type Feature,
	FIRST_PROMPT,
	HERO,
	HOW_IT_WORKS,
	ON_THE_DEVICE,
	SAFE_BY_DEFAULT,
	USE_CASES,
	WHAT_YOU_GET,
} from "./landing.data";
import { landingTitle } from "./seo";
import { docsRoute, encodeMarkdownUrl } from "./shared";

/** A section's heading and the sentence under it. */
function heading({ title, accent, lede }: { title: string; accent?: string; lede: string }): string[] {
	return [`## ${accent ? `${title} ${accent}` : title}`, lede];
}

function docsLink(text: string, page: string): string {
	return `[${text}](${encodeMarkdownUrl(page.split("/"))})`;
}

function card({ title, command, body, href }: Claim): string[] {
	return [`### ${title}`, `\`${command}\``, body, docsLink("Read more", href)];
}

function feature({ title, points, link, sample }: Feature): string[] {
	return [
		`### ${title}`,
		points.map((point) => `- ${point}`).join("\n"),
		...(sample ? [`${sample.label}:`, `\`\`\`\n${sample.code}\n\`\`\``] : []),
		docsLink(link.text, link.to),
	];
}

/**
 * The landing page's copy as Markdown, from the data its HTML renders. The lease board, the run chart and the recorded
 * clips are pictures and stay out. Links are root-relative; `page-markdown.ts` makes them absolute.
 */
export function landingMarkdown(): string {
	return [
		`# ${landingTitle}`,
		HERO.lede,
		HERO.pill,
		...heading(HOW_IT_WORKS),
		...HOW_IT_WORKS.steps.flatMap((step) => [`### ${step.n} ${step.title}`, step.body, `\`${step.command}\``]),
		...heading(BOARD_COPY),
		...heading(WHAT_YOU_GET),
		...WHAT_YOU_GET.cards.flatMap(card),
		...heading(ON_THE_DEVICE),
		...ON_THE_DEVICE.features.flatMap(feature),
		...heading(DEVICE_CONTROL),
		...DEVICE_CONTROL.clips.flatMap((clip) => [
			`### ${clip.title}`,
			clip.caption,
			docsLink(`${clip.tab} docs`, clip.href),
		]),
		...heading(SAFE_BY_DEFAULT),
		...SAFE_BY_DEFAULT.cards.flatMap(card),
		...heading(FIRST_PROMPT),
		`\`\`\`\n${FIRST_PROMPT.prompt}\n\`\`\``,
		...heading(USE_CASES),
		...USE_CASES.cards.flatMap(card),
		...heading(FAQ),
		...FAQ.items.flatMap(({ q, a }) => [`### ${q}`, a]),
		`## ${CLOSING.title}`,
		`[Docs](${docsRoute}/getting-started/quickstart.md) · [Every docs page](/llms.txt) · [Pricing](/pricing.md)`,
	].join("\n\n");
}
