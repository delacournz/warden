import type { ActionKind, CardView, EndedView, Message, View } from "./view-model";

type Child = HTMLElement | undefined;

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

function cardNode(card: CardView, onAction: (kind: ActionKind, leaseId: string) => void): HTMLElement {
	const buttons = card.actions.map(({ kind, label, disabled }) => {
		const button = document.createElement("button");
		button.type = "button";
		button.className = kind === "open" ? "primary" : "";
		button.textContent = label;
		button.disabled = disabled;
		button.dataset.key = `${kind}:${card.leaseId}`;
		button.addEventListener("click", () => onAction(kind, card.leaseId));
		return button;
	});
	return el("li", card.open ? "card open" : "card", [
		el("p", "title", card.name),
		el("p", "muted", card.about),
		el("p", card.time.urgent ? "time urgent" : "time", card.time.text),
		card.status ? el("p", `status ${card.status.tone}`, card.status.text) : undefined,
		buttons.length > 0 ? el("div", "actions", buttons) : undefined,
	]);
}

const endedNode = ({ name, text }: EndedView) =>
	el("li", "card ended", [el("p", "title", name), el("p", "muted", text)]);

/** Draws the whole view again; keyboard focus stays on the button that had it. */
export function render(root: HTMLElement, view: View, onAction: (kind: ActionKind, leaseId: string) => void): void {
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
