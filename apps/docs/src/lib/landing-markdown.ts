import {
	ANYWHERE,
	CLAIM,
	CLOSING,
	type Claim,
	type Clip,
	COMPARE,
	type DocsLink,
	DRIVE,
	FAQ,
	FIRST_PROMPT,
	HERO,
	KEEP,
	LOGOS,
	MARK_LABEL,
	type MatrixRow,
	PARALLEL,
	REACH,
	type ToolCell,
	VERIFY,
	type WardenCell,
	WORKS_WITH,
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

const more = ({ text, to }: DocsLink) => docsLink(text, to);

const list = (items: readonly string[]) => items.map((item) => `- ${item}`).join("\n");

const fence = (code: string) => `\`\`\`\n${code}\n\`\`\``;

function table(head: readonly string[], rows: readonly (readonly string[])[]): string {
	const line = (cells: readonly string[]) => `| ${cells.map((cell) => cell.replaceAll("|", "\\|")).join(" | ")} |`;
	return [line(head), line(head.map(() => "---")), ...rows.map(line)].join("\n");
}

function claim({ title, command, body, href }: Claim): string[] {
	return [`### ${title}`, `\`${command}\``, body, docsLink("Read more", href)];
}

function clip({ title, caption, tab, href }: Clip): string[] {
	return [`### ${title}`, caption, docsLink(`${tab} docs`, href)];
}

/** A tool's cell: what its site says, linked to the page that says it. Nothing found is never written as "doesn't". */
function toolCell(cell: ToolCell): string {
	if (cell.kind === "not-stated") return MARK_LABEL["not-stated"];
	const said = `[${cell.text}](${cell.url})`;
	return cell.mark === "partial" ? `${said} (${MARK_LABEL.partial})` : said;
}

function wardenCell(cell: WardenCell): string {
	if (cell.mark === "missing") return `${MARK_LABEL.missing}: ${cell.text}`;
	const said = docsLink(cell.text, cell.href);
	return cell.mark === "partial" ? `${said} (${MARK_LABEL.partial})` : said;
}

function comparison(): string[] {
	const { tools, rows, gapsTitle, gaps, bench, footnote, issue } = COMPARE;
	return [
		...heading(COMPARE),
		table(
			["capability", ...tools.map((tool) => `[${tool.name}](${tool.site})`), "warden"],
			rows.map((row: MatrixRow) => [
				row.capability,
				...tools.map((tool) => toolCell(row.cells[tool.id])),
				wardenCell(row.warden),
			])
		),
		`### ${gapsTitle}`,
		list(gaps.map((gap) => gap.text)),
		`### ${bench.title}`,
		bench.caption,
		table(
			["tool", "time", "version"],
			bench.bars.map((bar) => [bar.tool, `${bar.seconds} s`, bar.note])
		),
		bench.losses,
		more(bench.link),
		footnote,
		`[${issue.text}](${issue.url})`,
	];
}

/**
 * The landing page's copy as Markdown, from the data its HTML renders. The lease flow, the host link, the lease board
 * and the recorded clips are pictures and stay out. Links are root-relative; `page-markdown.ts` makes them absolute.
 */
export function landingMarkdown(): string {
	return [
		`# ${landingTitle}`,
		HERO.lede,
		HERO.pill,
		list(HERO.stack.map((job) => `${docsLink(job.job, job.href)}: \`${job.command}\`, ${job.line}`)),
		HERO.stackNote,
		...heading(ANYWHERE),
		list(ANYWHERE.points),
		ANYWHERE.limits,
		list(ANYWHERE.remote.map((remote) => `${remote.text} ${docsLink("Read more", remote.href)}`)),
		more(ANYWHERE.link),
		`${LOGOS.label} ${LOGOS.companies.map((company) => `[${company.name}](${company.url})`).join(", ")}`,
		`## ${WORKS_WITH.title}`,
		list(WORKS_WITH.agents.map((agent) => (agent.hook ? `${agent.name} (+hook)` : agent.name))),
		WORKS_WITH.note,
		...heading(CLAIM),
		...CLAIM.rows.flatMap(claim),
		more(CLAIM.link),
		...heading(DRIVE),
		fence(DRIVE.sample),
		fence(DRIVE.mcp),
		list(DRIVE.points),
		more(DRIVE.link),
		...heading(VERIFY),
		...VERIFY.clips.flatMap(clip),
		...claim(VERIFY.perf),
		...heading(KEEP),
		`${KEEP.sampleLabel}:`,
		fence(KEEP.sample),
		list(KEEP.points),
		more(KEEP.link),
		...heading(PARALLEL),
		PARALLEL.caption,
		list(PARALLEL.points),
		more(PARALLEL.link),
		...comparison(),
		...heading(REACH),
		...REACH.rows.flatMap(claim),
		...heading(FIRST_PROMPT),
		fence(FIRST_PROMPT.prompt),
		...heading(FAQ),
		...FAQ.items.flatMap(({ q, a }) => [`### ${q}`, a]),
		`## ${CLOSING.title} ${CLOSING.accent}`,
		`[Docs](${docsRoute}/getting-started/quickstart.md) · [Every docs page](/llms.txt) · [Pricing](/pricing.md)`,
	].join("\n\n");
}
