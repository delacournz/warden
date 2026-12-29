import {
	type ActionKind,
	type CardView,
	type EndedView,
	layoutOf,
	type Message,
	spokenOf,
	type View,
} from "./view-model";

type Child = HTMLElement | undefined;
type OnAction = (kind: ActionKind, leaseId: string) => void;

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

function cardNode(card: CardView, onAction: OnAction): HTMLElement {
	const buttons = card.actions.map(({ kind, label, disabled, primary }) => {
		const button = document.createElement("button");
		button.type = "button";
		button.className = kind === "open" || primary ? "primary" : "";
		button.textContent = label;
		button.disabled = disabled;
		button.dataset.key = `${kind}:${card.leaseId}`;
		button.addEventListener("click", () => onAction(kind, card.leaseId));
		return button;
	});
	return el("li", card.open ? "card open" : "card", [
		el("p", "title", card.name),
		el("p", "muted", card.about),
		clock(`card:${card.leaseId}`, timeClass(card), card.time.text),
		card.status ? el("p", `status ${card.status.tone}`, card.status.text) : undefined,
		buttons.length > 0 ? el("div", "actions", buttons) : undefined,
	]);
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
	]);
	for (const node of root.querySelectorAll<HTMLElement>("[data-clock]")) {
		const next = texts.get(node.dataset.clock ?? "");
		if (!next || node.textContent === next.text) continue;
		node.textContent = next.text;
		node.className = next.className;
	}
}

/** Draws the whole view again; keyboard focus stays on the button that had it. */
function render(root: HTMLElement, view: View, onAction: OnAction): void {
	const focused = document.activeElement instanceof HTMLElement ? document.activeElement.dataset.key : undefined;
	const nodes = [
		view.cards.length > 0
			? el(
					"ul",
					"",
					view.cards.map((card) => cardNode(card, onAction))
				)
			: undefined,
		view.notice ? el("p", "notice muted", view.notice) : undefined,
		view.ended.length > 0 ? el("h2", "", "Ended") : undefined,
		view.ended.length > 0 ? el("ul", "", view.ended.map(endedNode)) : undefined,
		view.message ? messageNode(view.message) : undefined,
	];
	root.replaceChildren(...nodes.filter((node) => node !== undefined));
	if (!focused) return;
	for (const button of root.querySelectorAll("button")) if (button.dataset.key === focused) button.focus();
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
	return (view) => {
		const layout = layoutOf(view);
		if (layout === drawn) tick(nodes.root, view);
		else render(nodes.root, view, onAction);
		drawn = layout;
		const text = spokenOf(view);
		if (nodes.spoken.textContent !== text) nodes.spoken.textContent = text;
	};
}
