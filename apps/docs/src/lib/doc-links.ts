import { compile } from "@mdx-js/mdx";
import { remarkGfm, remarkHeading } from "fumadocs-core/mdx-plugins";
import { rehypeRowAnchors } from "./row-anchors";

/** A page's anchors, or `UNKNOWN` for a live page whose anchors cannot be known statically. */
export const UNKNOWN = "unknown";
export type Anchors = Set<string> | typeof UNKNOWN;

/** What one docs page offers (`anchors`) and points at (`links`). */
export type PageLinks = { anchors: Set<string>; links: string[] };

type Property = string | number | boolean | null | undefined | (string | number)[];

type TreeNode = {
	type: string;
	tagName?: string;
	properties?: Record<string, Property>;
	attributes?: { type: string; name?: string; value?: unknown }[];
	children?: TreeNode[];
	value?: unknown;
};

/** A markdown link target or a quoted string that is a `/docs` path or a bare anchor, inside a JSX expression. */
const EXPRESSION_LINK = /\]\(((?:\/docs|#)[^)\s]*)\)|["'`](\/docs(?:[/#][^"'`\s]*)?)["'`]/g;

function expressionLinks(code: string): string[] {
	return [...code.matchAll(EXPRESSION_LINK)].map((match) => match[1] ?? match[2] ?? "");
}

/** The source of an attribute's `{...}` value. */
function expressionSource(value: unknown): string | undefined {
	if (typeof value !== "object" || value === null || !("value" in value)) return undefined;
	return typeof value.value === "string" ? value.value : undefined;
}

const FRONTMATTER = /^---\n[\s\S]*?\n---\n/;

/** `sims/ui.mdx` is `sims/ui`; `e2e/index.mdx` is `e2e`. */
export function pageSlug(file: string): string {
	return file.replace(/\.mdx?$/, "").replace(/(^|\/)index$/, "");
}

function record(node: TreeNode, out: PageLinks) {
	const attribute = (name: string): unknown =>
		node.type === "element" ? node.properties?.[name] : node.attributes?.find((a) => a.name === name)?.value;
	const id = attribute("id");
	if (typeof id === "string") out.anchors.add(id);
	const href = attribute("href");
	if (typeof href === "string") out.links.push(href);
	for (const { value } of node.attributes ?? []) out.links.push(...expressionLinks(expressionSource(value) ?? ""));
	if (node.type.endsWith("Expression") && typeof node.value === "string")
		out.links.push(...expressionLinks(node.value));
	for (const child of node.children ?? []) record(child, out);
}

/**
 * Compiles a page with the plugins the site uses for ids (`source.config.ts`: Fumadocs' GFM and heading slugger,
 * then the table-row anchors), so an anchor here is the anchor the page renders.
 */
export async function analyzePage(source: string, format: "md" | "mdx"): Promise<PageLinks> {
	const out: PageLinks = { anchors: new Set(), links: [] };
	const collect = () => (tree: TreeNode) => record(tree, out);
	await compile(source.replace(FRONTMATTER, ""), {
		format,
		remarkPlugins: [remarkGfm, remarkHeading],
		rehypePlugins: [rehypeRowAnchors, collect],
	});
	return out;
}

/**
 * The links of page `from` that reach no live page or no anchor on it. Only `/docs/...` and bare `#anchor` links are
 * judged. A redirect does not count: a link names the page where it lives now.
 */
export function brokenLinks(from: string, links: readonly string[], pages: ReadonlyMap<string, Anchors>): string[] {
	return links.filter((href) => {
		const internal = /^\/docs(?=[/#?]|$)/.test(href);
		if (!internal && !href.startsWith("#")) return false;
		const [path = "", anchor] = href.split("#");
		const slug = internal
			? path
					.replace(/^\/docs\/?/, "")
					.replace(/\?.*$/, "")
					.replace(/\.md$/, "")
					.replace(/\/$/, "")
			: from;
		const anchors = pages.get(slug);
		if (!anchors) return true;
		if (anchors === UNKNOWN) return false;
		return anchor !== undefined && anchor !== "" && !anchors.has(anchor);
	});
}

/** Every `https://warden.co.nz/docs...` URL in a text, as its `/docs...` path. */
export function docsUrls(text: string): string[] {
	return [...text.matchAll(/https:\/\/warden\.co\.nz(\/docs(?:\/[\w\-./#?=&]*|#[\w-]+)?)/g)].map((match) =>
		(match[1] ?? "").replace(/[.?]+$/, "")
	);
}
