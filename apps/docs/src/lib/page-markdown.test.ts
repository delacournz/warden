import { describe, expect, test } from "bun:test";
import { DEVICE_CONTROL, FAQ, LANDING, ON_THE_DEVICE, SAFE_BY_DEFAULT, USE_CASES, WHAT_YOU_GET } from "./landing.data";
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

	test("the landing carries every card, feature and clip with its docs page", async () => {
		const text = await render("index");
		const cards = [...WHAT_YOU_GET.cards, ...SAFE_BY_DEFAULT.cards, ...USE_CASES.cards];
		const items = [
			...cards.map(({ body, href }) => ({ copy: [body], href })),
			...ON_THE_DEVICE.features.map(({ points, link }) => ({ copy: points, href: link.to })),
			...DEVICE_CONTROL.clips.map(({ caption, href }) => ({ copy: [caption], href })),
		];
		for (const { copy, href } of items) {
			for (const line of copy) expect(text).toContain(line);
			expect(text).toContain(`](${siteUrl}/docs/${href}.md)`);
		}
	});

	test("no page leaves a root-relative link or an unrendered value", async () => {
		for (const name of ["index", "pricing", "privacy", "terms"]) {
			const text = await render(name);
			expect(text).not.toContain("](/");
			expect(text).not.toMatch(/undefined|\[object Object\]/);
		}
	});
});
