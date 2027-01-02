import { isFileHref } from "@/lib/shared";

/**
 * Every custom event the site sends, as one union. A new event is a new member
 * here, so a call site cannot misspell a name or forget a property, and the
 * analytics dashboard's event list is this type, read top to bottom.
 *
 * Every value is something the site wrote (a command, a prompt id, a heading,
 * a path) or a count; nothing a visitor typed, except a search query. PostHog
 * adds the page itself (`$pathname`), so no event repeats it.
 *
 * `placement` is where on the page the click happened: a `data-track-section`
 * name, a section's id, or a Fumadocs landmark (`sidebar`, `toc`, `nav`); see
 * `placementOf` in `clicks.ts`.
 *
 * `copy`, by `what`:
 * - `command`: an install line, with the package manager tab it was on
 * - `agent-prompt`: a block to paste into an agent, by its `prompt` id
 * - `code`: a code block's copy button, by its first line and title
 * - `selection`: text selected inside a code block and copied by hand
 * - `markdown`: a docs page's "Copy Markdown"
 */
export type AnalyticsEvent =
	| { name: "outbound"; url: string; placement: string }
	| { name: "download"; file: string; placement: string }
	| { name: "navigate"; to: string; label: string; placement: string }
	| { name: "open-in"; target: string }
	| { name: "copy"; what: "command"; command: string; manager: string; placement: string }
	| { name: "copy"; what: "agent-prompt"; prompt: string; placement: string }
	| { name: "copy"; what: "code" | "selection"; snippet: string; title: string; placement: string }
	| { name: "copy"; what: "markdown" }
	| { name: "search"; query: string; results: number }
	| { name: "search-select"; query: string; url: string; kind: string; position: number }
	| { name: "tab"; group: string; value: string; placement: string }
	| { name: "media"; action: "expand" | "show-code" | "show-clip"; clip: string }
	| { name: "faq"; question: string }
	| { name: "bench-filter"; filter: "platform" | "run"; value: string }
	| { name: "not-found"; path: string };

export type EventData = Record<string, string | number>;

/** The provider takes a name and a flat object; the union's discriminant is the name. */
export function eventPayload(event: AnalyticsEvent): { name: AnalyticsEvent["name"]; data: EventData } {
	const { name, ...data } = event;
	return { name, data };
}

/** What a link is, before the page around it is known. */
export type LinkKind =
	| { kind: "outbound"; url: string }
	| { kind: "download"; file: string }
	| { kind: "navigate"; to: string };

/**
 * What a click on a link means, from its href alone. Another host is
 * outbound; a same-origin path whose last segment has an extension
 * (`/llms.txt`, a page's `.md` twin) is a download, by the same test
 * `isFileHref` uses to decide a link cannot go through the router. Any other
 * same-origin link is navigation, kept with its fragment so a table of
 * contents jump says which heading.
 */
export function classifyLink(href: string, page: string): LinkKind | null {
	let url: URL;
	try {
		url = new URL(href, page);
	} catch {
		return null;
	}

	if (url.protocol !== "https:" && url.protocol !== "http:") return null;
	if (url.host !== new URL(page).host) return { kind: "outbound", url: url.href };
	if (isFileHref(url.pathname)) return { kind: "download", file: url.pathname };
	return { kind: "navigate", to: `${url.pathname}${url.hash}` };
}

/** The longest label or snippet an event carries; enough to tell two apart. */
export const MAX_TEXT = 80;

/** Whitespace collapsed and cut to {@link MAX_TEXT}, for labels read off the page. */
export function shortText(text: string | null | undefined): string {
	return (text ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_TEXT);
}

/** The first non-blank line of a code block, cut to {@link MAX_TEXT}: the command it starts with. */
export function firstLine(text: string | null | undefined): string {
	const line = (text ?? "").split("\n").find((l) => l.trim() !== "");
	return shortText(line);
}
