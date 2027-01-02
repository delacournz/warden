import { describe, expect, test } from "bun:test";
import {
	ANYWHERE,
	CLAIM,
	COMPARE,
	DRIVE,
	FAQ,
	HERO,
	KEEP,
	LANDING,
	MARK_LABEL,
	PARALLEL,
	REACH,
	VERIFY,
	WORKS_WITH,
} from "./landing.data";
import { pageMarkdown } from "./page-markdown";
import { PRICING, PRICING_SECTIONS } from "./pricing";
import { PRIVACY, PRIVACY_SECTIONS } from "./privacy";
import { siteUrl } from "./shared";
import { TERMS, TERMS_SECTIONS } from "./terms";

/** Root-relative links are made absolute in the Markdown, so copy is compared the same way. */
const absolute = (text: string) => text.replaceAll("](/", `](${siteUrl}/`);

const render = async (name: string) => {
	const response = pageMarkdown(name);
	expect(response.status).toBe(200);
	return response.text();
};

describe("pageMarkdown", () => {
	test("answers as Markdown whose canonical page is the HTML one", () => {
		for (const [name, path] of [
			["index", "/"],
			["pricing", "/pricing"],
			["privacy", "/privacy"],
			["terms", "/terms"],
		] as const) {
			const { headers } = pageMarkdown(name);
			expect(headers.get("content-type")).toBe("text/markdown; charset=utf-8");
			expect(headers.get("link")).toBe(`<${siteUrl}${path}>; rel="canonical"`);
		}
	});

	test("answers 404 for a name that is no page, inherited object keys included", () => {
		for (const name of ["nope", "toString", "__proto__", ""]) expect(pageMarkdown(name).status).toBe(404);
	});

	test("pricing and terms carry every section of the page's data", async () => {
		const pages = [
			{ text: await render("pricing"), page: PRICING, sections: PRICING_SECTIONS },
			{ text: await render("terms"), page: TERMS, sections: TERMS_SECTIONS },
		];
		for (const { text, page, sections } of pages) {
			expect(text.startsWith(`# ${page.title}\n`)).toBe(true);
			expect(text).toContain(page.lede);
			for (const section of sections) {
				expect(text).toContain(`\n## ${section.title}\n`);
				for (const paragraph of section.body) expect(text).toContain(absolute(paragraph));
			}
		}
		expect(pages[1]?.text).toContain(TERMS.updated);
	});

	test("privacy carries the glance, every section and every disclosure", async () => {
		const text = await render("privacy");
		expect(text).toContain(PRIVACY.updated);
		for (const line of PRIVACY.glance) expect(text).toContain(`- ${line}`);
		for (const section of PRIVACY_SECTIONS) {
			expect(text).toContain(`\n## ${section.title}\n`);
			for (const paragraph of [...section.body, ...(section.after ?? [])]) expect(text).toContain(absolute(paragraph));
			for (const row of section.disclosures ?? []) {
				const cells = [row.what, row.to, row.why].map((cell) => absolute(cell).replaceAll("|", "\\|"));
				expect(text).toContain(`| ${cells.join(" | ")} |`);
			}
		}
	});

	test("the landing carries every section and answer", async () => {
		const text = await render("index");
		for (const section of Object.values(LANDING)) {
			if ("title" in section) expect(text).toContain(`\n## ${section.title}`);
			if ("lede" in section) expect(text).toContain(section.lede);
		}
		for (const { q, a } of FAQ.items) expect(text).toContain(`### ${q}\n\n${absolute(a)}`);
	});

	test("the landing carries every claim with its command and docs page", async () => {
		const text = await render("index");
		const items = [
			...HERO.stack.map(({ command, line, href }) => ({ copy: [line, `\`${command}\``], href })),
			...[...CLAIM.rows, VERIFY.perf, ...REACH.rows].map(({ title, command, body, href }) => ({
				copy: [`### ${title}`, `\`${command}\``, body],
				href,
			})),
			...ANYWHERE.remote.map((claim) => ({ copy: [claim.text], href: claim.href })),
			...VERIFY.clips.map(({ title, caption, href }) => ({ copy: [`### ${title}`, caption], href })),
			...[ANYWHERE, DRIVE, KEEP, PARALLEL].map(({ points, link }) => ({ copy: points, href: link.to })),
		];
		for (const { copy, href } of items) {
			for (const line of copy) expect(text).toContain(line);
			expect(text).toContain(`](${siteUrl}/docs/${href}.md)`);
		}
		for (const { name } of WORKS_WITH.agents) expect(text).toContain(name);
		for (const sample of [DRIVE.sample, DRIVE.mcp, KEEP.sample]) expect(text).toContain(sample);
		for (const note of [ANYWHERE.limits, PARALLEL.caption]) expect(text).toContain(note);
	});

	test("the comparison keeps each tool's own words and links them", async () => {
		const text = await render("index");
		const lines = text.split("\n");
		for (const row of COMPARE.rows) {
			const line = lines.find((candidate) => candidate.startsWith(`| ${row.capability} |`)) ?? "";
			expect(line.match(/ \| /g)).toHaveLength(COMPARE.tools.length + 1);
			for (const { id } of COMPARE.tools) {
				const cell = row.cells[id];
				expect(line).toContain(cell.kind === "stated" ? `[${cell.text}](${cell.url})` : MARK_LABEL["not-stated"]);
			}
			expect(line).toContain(row.warden.text);
			if (row.warden.mark === "missing") expect(line).toContain(MARK_LABEL.missing);
		}
	});

	test("the comparison keeps warden's gaps and the benchmark's losses", async () => {
		const text = await render("index");
		for (const gap of COMPARE.gaps) expect(text).toContain(`- ${gap.text}`);
		for (const bar of COMPARE.bench.bars) expect(text).toContain(`| ${bar.tool} | ${bar.seconds} s | ${bar.note} |`);
		for (const copy of [COMPARE.bench.caption, COMPARE.bench.losses, COMPARE.footnote]) expect(text).toContain(copy);
	});

	test("no page leaves a root-relative link or an unrendered value", async () => {
		for (const name of ["index", "pricing", "privacy", "terms"]) {
			const text = await render(name);
			expect(text).not.toContain("](/");
			expect(text).not.toMatch(/undefined|\[object Object\]/);
		}
	});
});
