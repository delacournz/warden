import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { type Anchors, analyzePage, brokenLinks, docsUrls, pageSlug, UNKNOWN } from "./doc-links";

const ROOT = join(import.meta.dirname, "..", "..", "..", "..");
const CONTENT = join(ROOT, "apps", "docs", "content", "docs");
/**
 * Written by `scripts/generate-release-notes.ts` and gitignored, so a fresh checkout has no file and the test must not
 * depend on it. The page is live once built. Its headings are release versions, so its anchors are not judged.
 */
const GENERATED = "releases/index.md";

function filesUnder(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		if (entry.name === "node_modules") return [];
		const path = join(dir, entry.name);
		return entry.isDirectory() ? filesUnder(path) : [path];
	});
}

/** Source and skill files that print docs URLs to a reader. */
function printingFiles(): string[] {
	const sources = [
		join(ROOT, "apps", "cli", "src"),
		...readdirSync(join(ROOT, "packages"), { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => join(ROOT, "packages", entry.name, "src")),
	];
	return [
		...sources.flatMap((dir) => {
			try {
				return filesUnder(dir).filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file));
			} catch {
				return [];
			}
		}),
		...filesUnder(join(ROOT, "skills", "warden")),
	];
}

describe("pageSlug", () => {
	test("drops the extension and a trailing index", () => {
		expect(pageSlug("sims/ui.mdx")).toBe("sims/ui");
		expect(pageSlug("e2e/index.mdx")).toBe("e2e");
		expect(pageSlug("releases/index.md")).toBe("releases");
	});
});

describe("analyzePage", () => {
	const source = [
		"---",
		"title: A page",
		"---",
		"",
		"## Set up `warden ui` & friends",
		"## Again",
		"## Again",
		"## Named [#custom]",
		"",
		"| Command | What |",
		"|---|---|",
		"| `gesture pinch <scale>` | pinch \\| zoom |",
		"",
		"```bash",
		"# not a heading",
		"```",
		"",
		'[one](/docs/a#b) [two](#again) <Card href="/docs/c" title="c" />',
	].join("\n");

	test("collects heading, custom and table-row anchors, and no anchor from a code fence", async () => {
		const { anchors } = await analyzePage(source, "mdx");
		for (const id of ["set-up-warden-ui--friends", "again", "again-1", "custom", "gesture-pinch"]) {
			expect(anchors.has(id)).toBe(true);
		}
		expect(anchors.has("not-a-heading")).toBe(false);
	});

	test("collects markdown links and JSX hrefs", async () => {
		const { links } = await analyzePage(source, "mdx");
		for (const href of ["/docs/a#b", "#again", "/docs/c"]) expect(links).toContain(href);
	});
});

describe("analyzePage on JSX expressions", () => {
	test("collects the links inside attribute expressions, as a type table's descriptions have", async () => {
		const source = [
			"<TypeTable",
			'	type={{ a: { description: "see [x](/docs/a#b)." }, b: { description: "[y](#here)" } }}',
			"/>",
			"",
			'<Card href={"/docs/c"} title="c" />',
		].join("\n");
		const { links } = await analyzePage(source, "mdx");
		for (const href of ["/docs/a#b", "#here", "/docs/c"]) expect(links).toContain(href);
	});
});

describe("brokenLinks", () => {
	const pages = new Map([["a", new Set(["here"])]]);

	test("reports a missing page and a missing anchor, and passes the rest", () => {
		const links = ["/docs/a", "/docs/a#here", "/docs/a.md#here", "#here", "/pricing", "/docs/b", "/docs/a#gone", "#no"];
		expect(brokenLinks("a", links, pages)).toEqual(["/docs/b", "/docs/a#gone", "#no"]);
	});

	test("does not judge an anchor on a page whose anchors are unknown", () => {
		expect(brokenLinks("a", ["/docs/releases#v1", "/docs/releases"], new Map([["releases", UNKNOWN]]))).toEqual([]);
	});
});

describe("docsUrls", () => {
	test("finds printed docs URLs without the punctuation around them", () => {
		const text =
			'see https://warden.co.nz/docs/a#b. and "https://warden.co.nz/docs/c.md" (https://warden.co.nz/schemas/x)';
		expect(docsUrls(text)).toEqual(["/docs/a#b", "/docs/c.md"]);
	});
});

describe("the docs", async () => {
	const analyzed = await Promise.all(
		filesUnder(CONTENT)
			.filter((file) => /\.mdx?$/.test(file) && relative(CONTENT, file) !== GENERATED)
			.map(async (file) => {
				const name = relative(CONTENT, file);
				const format = file.endsWith(".mdx") ? "mdx" : "md";
				return { name, slug: pageSlug(name), ...(await analyzePage(readFileSync(file, "utf8"), format)) };
			})
	);
	const pages = new Map<string, Anchors>(analyzed.map((page) => [page.slug, page.anchors]));
	pages.set(pageSlug(GENERATED), UNKNOWN);

	test("has no broken internal link or anchor", () => {
		const broken = analyzed.flatMap((page) =>
			brokenLinks(page.slug, page.links, pages).map((href) => `${page.name}: ${href}`)
		);
		expect(broken).toEqual([]);
	});

	test("resolves every docs URL the CLI, the packages and the skill print", () => {
		const printed = printingFiles().flatMap((file) =>
			docsUrls(readFileSync(file, "utf8")).map((href) => ({ file: relative(ROOT, file), href }))
		);
		expect(printed.length).toBeGreaterThan(0);
		const broken = printed
			.filter(({ href }) => brokenLinks("", [href], pages).length > 0)
			.map(({ file, href }) => `${file}: ${href}`);
		expect(broken).toEqual([]);
	});
});
