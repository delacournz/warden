import { type AnalyticsEvent, classifyLink, firstLine, shortText } from "./events";

/**
 * Reading clicks and copies off the DOM, for the one delegated listener in
 * `track.ts`. Pure functions of an element, so they are tested against a real
 * DOM (happy-dom) without loading PostHog.
 */

/**
 * The nearest ancestor that names a part of the page. Our own markup tags
 * sections with `data-track-section`; landing sections with an id use it;
 * Fumadocs' layout is found by the ids and attributes it renders
 * (`nd-sidebar`, `nd-toc`, `data-toc-popover`, `nd-nav`, `nd-page`).
 */
const PLACEMENT = [
	"[data-track-section]",
	"section[id]",
	"[data-toc-popover]",
	'[id^="nd-"]',
	"footer",
	"header",
	"nav",
	"aside",
	'[role="dialog"]',
].join(", ");

/** Fumadocs ids, folded so a mobile and a desktop sidebar read the same. */
function fumadocsPlacement(id: string): string {
	const name = id.slice("nd-".length);
	if (name.endsWith("sidebar")) return "sidebar";
	if (name.startsWith("toc")) return "toc";
	if (name === "subnav" || name === "nav") return "nav";
	if (name.endsWith("-layout")) return "page";
	return name;
}

/** Where on the page `el` is, as a short stable name; `page` when nothing closer names it. */
export function placementOf(el: Element): string {
	const landmark = el.closest(PLACEMENT);
	if (!landmark) return "page";
	const tagged = landmark.getAttribute("data-track-section");
	if (tagged) return tagged;
	if (landmark.hasAttribute("data-toc-popover")) return "toc";
	if (landmark.id.startsWith("nd-")) return fumadocsPlacement(landmark.id);
	if (landmark.id) return landmark.id;
	if (landmark.getAttribute("role") === "dialog") return "dialog";
	return landmark.tagName.toLowerCase();
}

/**
 * Fumadocs' code-block copy button. It is Fumadocs' markup rather than ours, so
 * it is found by the label it renders (it reads "Copied Text" for a moment
 * after a click); the site is English-only.
 */
const CODE_COPY = 'figure button[aria-label="Copy Text"], figure button[aria-label="Copied Text"]';

/** Fumadocs' "Copy Markdown" button has no label of its own; `DocsToolbar` tags it. */
const MARKDOWN_COPY = '[data-track-copy="markdown"]';

/** A code block's title bar, when it has one (`title="warden.config.ts"`). */
function codeTitle(block: Element): string {
	return shortText(block.closest("figure")?.querySelector("figcaption")?.textContent);
}

/**
 * The page-actions popover's items ("Open in Claude", "View as Markdown").
 * Each item's text starts with its icon's SVG `<title>`, so the label is
 * matched at the end. Only inside a popup (Base UI renders it as
 * `role="dialog"`), so a docs link reading "Open in Xcode" stays a link.
 */
function openInTarget(anchor: Element): string | null {
	if (!anchor.closest('[role="dialog"]')) return null;
	const text = shortText(anchor.textContent);
	if (text.endsWith("View as Markdown")) return "markdown";
	const match = /Open in (.+)$/.exec(text);
	if (!match?.[1]) return null;
	return match[1].toLowerCase().replace(/\s+/g, "-");
}

/**
 * A tablist's name: its `aria-label`, else its tabs' labels joined
 * (`npm/bun/pnpm/yarn`, `iOS/Android`), since Fumadocs' MDX `Tabs` carry no
 * label and every set would otherwise read as one.
 */
function tabGroup(list: Element | null): string {
	const label = shortText(list?.getAttribute("aria-label"));
	if (label) return label;
	const names = [...(list?.querySelectorAll('[role="tab"]') ?? [])].map((t) => shortText(t.textContent));
	return shortText(names.join("/")) || "tabs";
}

/** By node type rather than `instanceof`, which differs per window (and per test DOM). */
export function isElement(node: Node | EventTarget): node is Element {
	return "nodeType" in node && node.nodeType === 1;
}

/**
 * The one event a click means, or null. Tabs in a tablist marked
 * `data-tracked` are left to the component, which also sees arrow keys.
 */
export function classifyClick(target: Element, page: string): AnalyticsEvent | null {
	const code = target.closest(CODE_COPY);
	if (code) {
		const pre = code.closest("figure")?.querySelector("pre");
		return {
			name: "copy",
			what: "code",
			snippet: firstLine(pre?.textContent),
			title: codeTitle(code),
			placement: placementOf(code),
		};
	}

	if (target.closest(MARKDOWN_COPY)) return { name: "copy", what: "markdown" };

	const tab = target.closest('[role="tab"]');
	if (tab) {
		const list = tab.closest('[role="tablist"]');
		if (list?.hasAttribute("data-tracked") || tab.getAttribute("aria-selected") === "true") return null;
		return {
			name: "tab",
			group: tabGroup(list),
			value: shortText(tab.textContent),
			placement: placementOf(tab),
		};
	}

	const anchor = target.closest("a[href]");
	if (!anchor) return null;

	const openIn = openInTarget(anchor);
	if (openIn) return { name: "open-in", target: openIn };

	const link = classifyLink(anchor.getAttribute("href") ?? "", page);
	if (!link) return null;
	const placement = placementOf(anchor);
	if (link.kind === "outbound") return { name: "outbound", url: link.url, placement };
	if (link.kind === "download") return { name: "download", file: link.file, placement };
	const label = shortText(anchor.getAttribute("aria-label")) || shortText(anchor.textContent);
	return { name: "navigate", to: link.to, label, placement };
}

/**
 * A copy the visitor made by hand (select, then Cmd/Ctrl+C) inside a code
 * block or inline code. Our buttons write through `navigator.clipboard`, which
 * fires no `copy` event, so nothing here double-counts them. Reports the block
 * the selection started in, by its first line, never the selected text.
 */
export function classifySelectionCopy(start: Node | null): AnalyticsEvent | null {
	if (!start) return null;
	const el = isElement(start) ? start : start.parentElement;
	if (!el) return null;
	const block = el.closest("pre") ?? el.closest("code");
	if (!block) return null;
	return {
		name: "copy",
		what: "selection",
		snippet: firstLine(block.textContent),
		title: codeTitle(block),
		placement: placementOf(block),
	};
}
