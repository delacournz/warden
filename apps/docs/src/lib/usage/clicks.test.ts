import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { classifyClick, classifySelectionCopy, placementOf } from "./clicks";

const PAGE = "https://warden.co.nz/docs/quickstart";

/** A fresh document holding `html`; returns a lookup by `data-t` test handle. */
function dom(html: string): (handle: string) => Element {
	const window = new Window({ url: PAGE });
	window.document.body.innerHTML = html;
	return (handle) => {
		const el = window.document.querySelector(`[data-t="${handle}"]`);
		if (!el) throw new Error(`no element ${handle}`);
		return el as unknown as Element;
	};
}

describe("placementOf", () => {
	test("prefers a data-track-section tag, then a section id, then a landmark", () => {
		const $ = dom(`
			<section id="demo"><div data-track-section="hero"><b data-t="tagged"></b></div><i data-t="sec"></i></section>
			<footer><a data-t="foot"></a></footer>
			<p data-t="none"></p>`);
		expect(placementOf($("tagged"))).toBe("hero");
		expect(placementOf($("sec"))).toBe("demo");
		expect(placementOf($("foot"))).toBe("footer");
		expect(placementOf($("none"))).toBe("page");
	});

	test("names Fumadocs' layout regions", () => {
		const $ = dom(`
			<div id="nd-notebook-layout">
				<aside id="nd-sidebar"><a data-t="side"></a></aside>
				<div id="nd-mobile-sidebar"><a data-t="mside"></a></div>
				<div id="nd-toc"><a data-t="toc"></a></div>
				<div data-toc-popover><a data-t="tocpop"></a></div>
				<article id="nd-page"><a data-t="body"></a></article>
			</div>`);
		expect(placementOf($("side"))).toBe("sidebar");
		expect(placementOf($("mside"))).toBe("sidebar");
		expect(placementOf($("toc"))).toBe("toc");
		expect(placementOf($("tocpop"))).toBe("toc");
		expect(placementOf($("body"))).toBe("page");
	});
});

describe("classifyClick", () => {
	test("a Fumadocs code-block copy button reports the block's first line and title", () => {
		const $ = dom(`
			<article id="nd-page"><figure class="shiki">
				<div><figcaption>warden.config.ts</figcaption><div><button aria-label="Copy Text"><svg data-t="icon"></svg></button></div></div>
				<div role="region"><pre><code>
export default defineConfig({
})</code></pre></div>
			</figure></article>`);
		expect(classifyClick($("icon"), PAGE)).toEqual({
			name: "copy",
			what: "code",
			snippet: "export default defineConfig({",
			title: "warden.config.ts",
			placement: "page",
		});
	});

	test("the tagged Copy Markdown button", () => {
		const $ = dom(`<button data-track-copy="markdown"><span data-t="label">Copy Markdown</span></button>`);
		expect(classifyClick($("label"), PAGE)).toEqual({ name: "copy", what: "markdown" });
	});

	test("an untracked tab reports its group and value; a selected or self-tracked one is skipped", () => {
		const $ = dom(`
			<div role="tablist" aria-label="Package manager"><button role="tab" aria-selected="false" data-t="bun">bun</button><button role="tab" aria-selected="true" data-t="npm">npm</button></div>
			<div role="tablist"><button role="tab" data-t="plain">Android</button></div>
			<div role="tablist" data-tracked><button role="tab" data-t="mine">ios</button></div>`);
		expect(classifyClick($("bun"), PAGE)).toEqual({
			name: "tab",
			group: "Package manager",
			value: "bun",
			placement: "page",
		});
		expect(classifyClick($("plain"), PAGE)).toMatchObject({ group: "Android", value: "Android" });
		expect(classifyClick($("npm"), PAGE)).toBeNull();
		expect(classifyClick($("mine"), PAGE)).toBeNull();
	});

	test("the page-actions popover's items are open-in, by target, not outbound", () => {
		const $ = dom(`<div role="dialog">
			<a href="https://claude.ai/new?q=Read" data-t="claude"><svg><title>Anthropic</title></svg>Open in Claude</a>
			<a href="https://scira.ai/?q=x" data-t="scira"><svg><title>Scira AI</title></svg>Open in Scira AI</a>
			<a href="/docs/quickstart.md" data-t="md"><svg></svg>View as Markdown</a></div>
			<a href="https://developer.apple.com/xcode/" data-t="prose">Open in Xcode</a>`);
		expect(classifyClick($("claude"), PAGE)).toEqual({ name: "open-in", target: "claude" });
		expect(classifyClick($("scira"), PAGE)).toEqual({ name: "open-in", target: "scira-ai" });
		expect(classifyClick($("md"), PAGE)).toEqual({ name: "open-in", target: "markdown" });
		expect(classifyClick($("prose"), PAGE)).toMatchObject({ name: "outbound" });
	});

	test("links: outbound, download and navigation, each with where it was", () => {
		const $ = dom(`
			<footer>
				<a href="https://github.com/delacournz/warden" data-t="gh">GitHub</a>
				<a href="/llms.txt" data-t="llms">llms</a>
			</footer>
			<section data-track-section="hero"><a href="/docs/getting-started/quickstart"><span data-t="cta">Get started</span></a></section>
			<a href="/docs/e2e" aria-label="Read more: e2e" data-t="aria">Read more →</a>`);
		expect(classifyClick($("gh"), PAGE)).toEqual({
			name: "outbound",
			url: "https://github.com/delacournz/warden",
			placement: "footer",
		});
		expect(classifyClick($("llms"), PAGE)).toEqual({ name: "download", file: "/llms.txt", placement: "footer" });
		expect(classifyClick($("cta"), PAGE)).toEqual({
			name: "navigate",
			to: "/docs/getting-started/quickstart",
			label: "Get started",
			placement: "hero",
		});
		expect(classifyClick($("aria"), PAGE)).toMatchObject({ label: "Read more: e2e" });
	});

	test("anything else is nothing", () => {
		const $ = dom(`<p data-t="p">text</p><a data-t="nohref">x</a>`);
		expect(classifyClick($("p"), PAGE)).toBeNull();
		expect(classifyClick($("nohref"), PAGE)).toBeNull();
	});
});

describe("classifySelectionCopy", () => {
	test("a selection in a code block reports the block, not the selected text", () => {
		const $ = dom(`<figure><figcaption>shell</figcaption><pre><code><span data-t="line">warden claim ios --json</span>
warden ui open</code></pre></figure>`);
		const text = $("line").firstChild;
		expect(classifySelectionCopy(text as unknown as Node)).toEqual({
			name: "copy",
			what: "selection",
			snippet: "warden claim ios --json",
			title: "shell",
			placement: "page",
		});
	});

	test("inline code counts; prose and nothing do not", () => {
		const $ = dom(`<p data-t="prose">run <code data-t="inline">warden doctor</code></p>`);
		expect(classifySelectionCopy($("inline"))).toMatchObject({ what: "selection", snippet: "warden doctor" });
		expect(classifySelectionCopy($("prose"))).toBeNull();
		expect(classifySelectionCopy(null)).toBeNull();
	});
});
