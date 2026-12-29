import {
	type Action,
	type ActionKind,
	type CardView,
	type EndedView,
	layoutOf,
	type Message,
	type StartView,
	spokenOf,
	type View,
} from "./view-model";

type Child = HTMLElement | undefined;
type OnAction = (kind: ActionKind, target: string) => void;

/** Text goes in as text, never as markup: device names and labels come from other programs. */
function el(tag: string, className: string, content: string | readonly Child[]): HTMLElement {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (typeof content === "string") node.textContent = content;
	else node.append(...content.filter((child) => child !== undefined));
	return node;
}

function messageNode({ title, detail, command }: Message): HTMLElement {
	return el("div", "message", [
		el("p", "title", title),
		detail ? el("p", "muted", detail) : undefined,
		command ? el("code", "", command) : undefined,
	]);
}

/** A text that changes with the clock, found again by its key. */
function clock(key: string, className: string, text: string): HTMLElement {
	const node = el("p", className, text);
	node.dataset.clock = key;
	return node;
}

const timeClass = ({ time }: CardView) => (time.urgent ? "time urgent" : "time");

function buttonNode({ kind, target, label, primary, disabled }: Action, onAction: OnAction): HTMLElement {
	const button = document.createElement("button");
	button.type = "button";
	button.className = primary ? "primary" : "";
	button.textContent = label;
	button.disabled = disabled;
	button.dataset.key = `${kind} ${target}`;
	button.dataset.target = target;
	button.addEventListener("click", () => onAction(kind, target));
	return button;
}

const actionsNode = (actions: readonly Action[], onAction: OnAction): Child =>
	actions.length > 0
		? el(
				"div",
				"actions",
				actions.map((action) => buttonNode(action, onAction))
			)
		: undefined;

function cardNode(card: CardView, onAction: OnAction): HTMLElement {
	return el("li", card.open ? "card open" : "card", [
		el("p", "title", card.name),
		el("p", "muted", card.about),
		clock(`card:${card.leaseId}`, timeClass(card), card.time.text),
		card.status ? el("p", `status ${card.status.tone}`, card.status.text) : undefined,
		actionsNode(card.actions, onAction),
	]);
}

/** One row whatever state it is in, so a start moves nothing below it. Only a failure, with its reason, is taller. */
function startNode({ platform, tone, text, clock: time, actions }: StartView, onAction: OnAction): HTMLElement {
	const words = text
		? el("div", `words ${tone}`, [el("p", "", text), time ? clock(`start:${platform}`, "time", time) : undefined])
		: undefined;
	return el("li", text ? `start ${tone}` : "start idle", [words, actionsNode(actions, onAction)]);
}

const endedNode = ({ leaseId, name, text }: EndedView) =>
	el("li", "card ended", [el("p", "title", name), clock(`ended:${leaseId}`, "muted", text)]);

/** Moves the clocks of a view that is already drawn on. */
function tick(root: HTMLElement, view: View): void {
	const texts = new Map<string, { className: string; text: string }>([
		...view.cards.map(
			(card) => [`card:${card.leaseId}`, { className: timeClass(card), text: card.time.text }] as const
		),
		...view.ended.map(({ leaseId, text }) => [`ended:${leaseId}`, { className: "muted", text }] as const),
		...view.starts.map((start) => [`start:${start.platform}`, { className: "time", text: start.clock ?? "" }] as const),
	]);
	for (const node of root.querySelectorAll<HTMLElement>("[data-clock]")) {
		const next = texts.get(node.dataset.clock ?? "");
		if (!next || node.textContent === next.text) continue;
		node.textContent = next.text;
		node.className = next.className;
	}
}

const listNode = (className: string, items: readonly HTMLElement[]): Child =>
	items.length > 0 ? el("ul", className, items) : undefined;

/** Draws the whole view again. */
function render(root: HTMLElement, view: View, onAction: OnAction): void {
	const nodes = [
		view.workspace ? el("h1", "", view.workspace) : undefined,
		...view.foreign.map((text) => el("p", "foreign", text)),
		view.message ? messageNode(view.message) : undefined,
		listNode(
			"cards",
			view.cards.map((card) => cardNode(card, onAction))
		),
		view.notice ? el("p", "notice muted", view.notice) : undefined,
		listNode(
			view.cards.length > 0 ? "starts quiet" : "starts",
			view.starts.map((start) => startNode(start, onAction))
		),
		view.hint ? el("p", "hint muted", view.hint) : undefined,
		view.ended.length > 0 ? el("h2", "", "Ended") : undefined,
		listNode("cards", view.ended.map(endedNode)),
	];
	root.replaceChildren(...nodes.filter((node) => node !== undefined));
}

type Focus = { key: string; target: string };

function focusIn(root: HTMLElement): Focus | undefined {
	const active = document.activeElement;
	if (!(active instanceof HTMLElement) || !root.contains(active)) return undefined;
	const { key, target } = active.dataset;
	return key && target ? { key, target } : undefined;
}

/** Puts keyboard focus back on the same button, else on the first one for the same device or start. True if it could. */
function refocus(root: HTMLElement, focus: Focus): boolean {
	const usable = [...root.querySelectorAll("button")].filter((button) => !button.disabled);
	const next =
		usable.find((button) => button.dataset.key === focus.key) ??
		usable.find((button) => button.dataset.target === focus.target);
	next?.focus();
	return next !== undefined;
}

/**
 * Shows views in the panel. A view that differs only by its clocks keeps every node, so a click is never lost to a
 * button replaced under the pointer. `spoken` is the live region: it changes only with a message or a status.
 */
export function createPanel(
	nodes: { root: HTMLElement; spoken: HTMLElement },
	onAction: OnAction
): (view: View) => void {
	let drawn = "";
	/** Focus that has no button to go to for now: they are all disabled while a request runs. */
	let waiting: Focus | undefined;
	function redraw(view: View): void {
		const focus = focusIn(nodes.root) ?? (document.hasFocus() ? waiting : undefined);
		render(nodes.root, view, onAction);
		waiting = focus && !refocus(nodes.root, focus) ? focus : undefined;
	}
	return (view) => {
		const layout = layoutOf(view);
		if (layout === drawn) tick(nodes.root, view);
		else redraw(view);
		drawn = layout;
		const text = spokenOf(view);
		if (nodes.spoken.textContent !== text) nodes.spoken.textContent = text;
	};
}
