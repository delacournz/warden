import { landingMarkdown } from "./landing-markdown";
import { PRICING, PRICING_SECTIONS } from "./pricing";
import { type Disclosure, PRIVACY, PRIVACY_SECTIONS } from "./privacy";
import { markdownTwinHeaders } from "./seo";
import { pricingRoute, privacyRoute, siteUrl, termsRoute } from "./shared";
import { TERMS, TERMS_SECTIONS } from "./terms";

/**
 * The pages outside the docs as Markdown, for a client that asks for `text/markdown`. Each is rendered from the data
 * its HTML page reads, so the two cannot disagree; no copy is written here. Their `RichText` marks are already
 * Markdown.
 */

type Section = {
	title: string;
	body: readonly string[];
	disclosures?: readonly Disclosure[];
	after?: readonly string[];
};

const cell = (text: string) => text.replaceAll("|", "\\|");

function disclosureTable(rows: readonly Disclosure[]): string {
	return [
		"| What | Goes to | Why |",
		"| --- | --- | --- |",
		...rows.map((row) => `| ${cell(row.what)} | ${cell(row.to)} | ${cell(row.why)} |`),
	].join("\n");
}

function section({ title, body, disclosures, after = [] }: Section): string[] {
	return [`## ${title}`, ...body, ...(disclosures ? [disclosureTable(disclosures)] : []), ...after];
}

function pricingMarkdown(): string {
	return [`# ${PRICING.title}`, PRICING.lede, ...PRICING_SECTIONS.flatMap(section)].join("\n\n");
}

function termsMarkdown(): string {
	return [`# ${TERMS.title}`, `Last updated ${TERMS.updated}`, TERMS.lede, ...TERMS_SECTIONS.flatMap(section)].join(
		"\n\n"
	);
}

function privacyMarkdown(): string {
	return [
		`# ${PRIVACY.title}`,
		`Last updated ${PRIVACY.updated}`,
		PRIVACY.lede,
		"## At a glance",
		PRIVACY.glance.map((line) => `- ${line}`).join("\n"),
		...PRIVACY_SECTIONS.flatMap(section),
	].join("\n\n");
}

const PAGES: ReadonlyMap<string, { path: string; render: () => string }> = new Map([
	["index", { path: "/", render: landingMarkdown }],
	["pricing", { path: pricingRoute, render: pricingMarkdown }],
	["privacy", { path: privacyRoute, render: privacyMarkdown }],
	["terms", { path: termsRoute, render: termsMarkdown }],
]);

/** The response for `/<name>.md`: the page's Markdown with its links made absolute, or a 404 when there is no such page. */
export function pageMarkdown(name: string): Response {
	const page = PAGES.get(name);
	if (!page) {
		return new Response("Not found\n", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
	}
	const text = `${page.render().replaceAll("](/", `](${siteUrl}/`)}\n`;
	return new Response(text, { headers: markdownTwinHeaders(page.path) });
}
