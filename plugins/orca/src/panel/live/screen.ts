import type { InputFrame } from "@delacour/warden-embed/input-frame";
import { createPlayer, type Player } from "@delacour/warden-embed/player";
import type { AccessUnit } from "@delacour/warden-embed/protocol";
import { createTextBatcher } from "@delacour/warden-embed/text-batcher";
import { classifyTypingKey, TYPING_BUFFER_MS } from "@delacour/warden-embed/typing-keys";
import { createTouch, type Placement, placementOf } from "@delacour/warden-embed/view/touch";
import { createTurn } from "@delacour/warden-embed/view/turn";
import { FRAMES_EVENT, type FramesPost } from "../../live-protocol";
import type { OrcaFrame } from "../../orca-api";
import { createLiveController, type LiveController, type LiveState } from "./controller";
import { createWheel } from "./wheel";
import { type LiveAction, wordsFor } from "./words";

const icon = (path: string) => `<svg viewBox="0 0 20 20" aria-hidden="true">${path}</svg>`;
/** Fixed markup only: every name and message goes in as text. */
const MARKUP = `
<header>
	<button data-live="back" class="live-icon" type="button" aria-label="Back to devices" title="Back to devices">${icon('<path d="M12 4.5 6.5 10l5.5 5.5"/>')}</button>
	<div class="live-who"><p data-live="name" class="title"></p><p data-live="note" class="muted" role="status"></p></div>
</header>
<div class="live-stage">
	<div data-live="device" class="live-device"><canvas data-live="canvas" width="0" height="0" tabindex="-1" role="img"></canvas></div>
	<div data-live="notice" class="live-notice" role="status">
		<span class="live-spinner" aria-hidden="true"></span>
		<p data-live="title" class="title"></p>
		<p data-live="detail" class="muted"></p>
		<div data-live="actions" class="actions"></div>
	</div>
</div>
<div class="live-controls" role="toolbar" aria-label="Device controls">
	<button data-live="home" class="live-icon" type="button" aria-label="Home" title="Home">${icon('<path d="M3.5 9 10 3.5 16.5 9M5.5 7.8v8.7h9V7.8"/>')}</button>
	<button data-live="rotate" class="live-icon" type="button" aria-label="Rotate" title="Rotate">${icon('<path d="M15.9 8A6.3 6.3 0 1 0 16.3 11M16.5 4v4h-4"/>')}</button>
	<button data-live="type" class="live-icon" type="button" aria-label="Type on the device" aria-pressed="false" title="Type on the device (Esc to stop)">${icon('<rect x="2.5" y="5" width="15" height="10" rx="2"/><path d="M5.5 8h.01M8.5 8h.01M11.5 8h.01M14.5 8h.01M7 12h6"/>')}</button>
</div>`;

const PLATFORM_NAMES = { ios: "iOS", android: "Android" } as const;
const NOTE_MS = 4_000;
/** The page draws nothing for this long only when it is out of sight. */
const UNSEEN_MS = 1_500;
/** A look at which way the app draws takes most of a second, so the pointer's arrival starts one. */
const LOOK_AGAIN_MS = 3_000;

export type LiveScreen = Pick<LiveController, "start" | "stop" | "leased" | "broken">;

/** The live view in place of the list: the picture, a finger, the wheel and the keys on it, and the device's buttons. */
export function createLiveScreen({
	list,
	root,
	orca,
	openTab,
}: {
	list: HTMLElement;
	root: HTMLElement;
	orca: OrcaFrame;
	/** Shows the device in Orca's own tab instead. */
	openTab: (leaseId: string) => void;
}): LiveScreen {
	root.innerHTML = MARKUP;
	const part = <T extends HTMLElement = HTMLElement>(name: string) =>
		root.querySelector(`[data-live="${name}"]`) as unknown as T;
	const canvas = part<HTMLCanvasElement>("canvas");
	const device = part("device");
	const note = part("note");
	const type = part<HTMLButtonElement>("type");
	const home = part<HTMLButtonElement>("home");
	const rotate = part<HTMLButtonElement>("rotate");

	let state: LiveState = { kind: "off" };
	const turn = createTurn();
	let player: Player | undefined;
	let typing = false;
	let noteTimer: ReturnType<typeof setTimeout> | undefined;
	let lookedAt = Number.NEGATIVE_INFINITY;

	let drawnAt = 0;
	const watchFrames = () => {
		drawnAt = performance.now();
		if (state.kind !== "off") requestAnimationFrame(watchFrames);
	};
	const visible = () => document.visibilityState === "visible" && performance.now() - drawnAt < UNSEEN_MS;

	const live = createLiveController({
		request: (name, input, timeoutMs) => orca.plugin.request(name, input, { timeoutMs }),
		visible,
		sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
		newId: () => crypto.randomUUID(),
		onState: show,
		onUnits: play,
		onDrawn: (way) => {
			turn.read(way);
			layout();
		},
		onRefused: say,
	});
	document.addEventListener("visibilitychange", () => live.look());
	orca.plugin.on(FRAMES_EVENT, (post) => live.frames(post as unknown as FramesPost));

	/** The line under the name: a passing remark, else how to stop typing. */
	function say(text?: string): void {
		clearTimeout(noteTimer);
		note.textContent = text ?? (typing ? "Keys go to the device. Esc to stop" : "");
		if (text !== undefined) noteTimer = setTimeout(() => say(), NOTE_MS);
	}

	/** An iPhone's frame stays upright while its content turns: the picture is turned to match. */
	const turned = () => turn.orientation === "landscape" && canvas.height > canvas.width;
	function layout(): void {
		const { width, height } = canvas;
		if (width === 0 || height === 0) return;
		device.toggleAttribute("data-turned", turned());
		device.style.setProperty("--aspect", String(turned() ? height / width : width / height));
	}
	new MutationObserver(() => {
		layout();
		live.ask("shape");
	}).observe(canvas, { attributes: true, attributeFilter: ["width", "height"] });

	function play(units: AccessUnit[], fresh: boolean): void {
		if (fresh || player === undefined) {
			player?.close();
			const made = createPlayer(canvas, {
				onNeedKeyframe: () => live.ask("keyframe"),
				onError: (message) => console.warn(`live view: ${message}`),
			});
			player = made.success ? made.data : undefined;
			if (!made.success) say("This version of Orca cannot play the device's video.");
		}
		player?.push(units);
	}

	function setTyping(on: boolean): void {
		typing = on && state.kind === "live";
		type.setAttribute("aria-pressed", String(typing));
		if (typing) canvas.focus({ preventScroll: true });
		say();
	}

	function run(action: LiveAction): void {
		if (action === "again") {
			live.again();
			return;
		}
		const leaseId = state.kind === "off" ? undefined : state.target.leaseId;
		live.stop();
		if (action === "tab" && leaseId) openTab(leaseId);
	}

	/** The words over the picture; returns the button to go on with. */
	function drawNotice(next: LiveState): HTMLButtonElement | undefined {
		const words = wordsFor(next);
		part("notice").hidden = words === undefined;
		part("title").textContent = words?.title ?? "";
		part("detail").textContent = words?.detail ?? "";
		const buttons = (words?.actions ?? []).map(({ kind, label }, index) => {
			const button = document.createElement("button");
			button.type = "button";
			button.textContent = label;
			if (index === 0) button.className = "primary";
			button.addEventListener("click", () => run(kind));
			return button;
		});
		part("actions").replaceChildren(...buttons);
		return buttons[0];
	}

	function drawDevice(next: LiveState): void {
		if (next.kind === "live") {
			const { name, platform } = next.device;
			part("name").textContent = name;
			canvas.setAttribute("aria-label", `${name}, live ${PLATFORM_NAMES[platform]} screen`);
		} else {
			wheel.lift();
			player?.close();
			player = undefined;
			part("name").textContent = next.kind === "off" ? "" : next.target.name;
		}
		canvas.tabIndex = next.kind === "live" ? 0 : -1;
		for (const button of [home, rotate, type]) button.disabled = next.kind !== "live";
	}

	function show(next: LiveState): void {
		const wasOff = state.kind === "off";
		state = next;
		const on = next.kind !== "off";
		root.hidden = !on;
		list.hidden = on;
		root.dataset.state = next.kind;
		if (next.kind === "connecting") turn.restart();
		drawDevice(next);
		const button = drawNotice(next);
		setTyping(typing);
		// A view that opens by itself must not take the keyboard from where the person is typing.
		const keys = document.hasFocus();
		if (wasOff && on) {
			watchFrames();
			if (keys) part("back").focus({ preventScroll: true });
		} else if (keys) button?.focus({ preventScroll: true });
	}

	const box = () => {
		const { left, top, width, height } = device.getBoundingClientRect();
		return { left, top, width, height };
	};
	const place = (): Placement | undefined => {
		if (state.kind !== "live" || canvas.width === 0) return undefined;
		return placementOf({
			box: box(),
			picture: { width: canvas.width, height: canvas.height },
			device: state.device.screen,
			platform: state.device.platform,
			turned: turned(),
			...(turn.drawn ? { drawn: turn.drawn } : {}),
		});
	};
	const send = (frame: InputFrame) => live.send(frame);
	const touch = createTouch({ place, send });
	const clearTimer = (timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>);
	const wheel = createWheel({ touch, box, setTimer: (task, ms) => setTimeout(task, ms), clearTimer });

	canvas.addEventListener("pointerenter", () => {
		if (state.kind !== "live" || performance.now() - lookedAt < LOOK_AGAIN_MS) return;
		lookedAt = performance.now();
		live.ask("shape");
	});
	canvas.addEventListener("pointerdown", (event) => {
		if (event.button !== 0) return;
		wheel.lift();
		if (!touch.down(event.pointerId, event.clientX, event.clientY)) return;
		canvas.setPointerCapture(event.pointerId);
		setTyping(true);
	});
	canvas.addEventListener("pointermove", (event) => touch.move(event.pointerId, event.clientX, event.clientY));
	canvas.addEventListener("pointerup", (event) => touch.up(event.pointerId, event.clientX, event.clientY));
	canvas.addEventListener("pointercancel", (event) => touch.cancel(event.pointerId));
	canvas.addEventListener("contextmenu", (event) => event.preventDefault());
	canvas.addEventListener(
		"wheel",
		(event) => {
			event.preventDefault();
			wheel.turn(event);
		},
		{ passive: false }
	);

	const text = createTextBatcher({
		send: (typed) => send({ type: "input", text: typed }),
		delayMs: TYPING_BUFFER_MS,
		setTimer: (task, ms) => setTimeout(task, ms),
		clearTimer,
	});
	canvas.addEventListener("keydown", (event) => {
		if (!typing) {
			if (event.key !== "Enter") return;
			event.preventDefault();
			return setTyping(true);
		}
		const pressed = classifyTypingKey(event);
		// A paste comes as its own event, with the text.
		if (pressed === null || pressed.kind === "paste") return;
		event.preventDefault();
		if (pressed.kind === "text") return text.push(pressed.text);
		text.flush();
		if (pressed.kind === "key") return send({ type: "key", key: pressed.key });
		setTyping(false);
		type.focus();
	});
	canvas.addEventListener("blur", () => setTyping(false));
	document.addEventListener("paste", (event) => {
		if (!typing || document.activeElement !== canvas) return;
		event.preventDefault();
		const pasted = event.clipboardData?.getData("text/plain") ?? "";
		if (pasted !== "") send({ type: "input", text: pasted, paste: true });
	});

	part("back").addEventListener("click", () => live.stop());
	home.addEventListener("click", () => send({ type: "goHome" }));
	rotate.addEventListener("click", () => {
		send({ type: "orientation", orientation: turn.press() });
		layout();
	});
	type.addEventListener("click", () => setTyping(!typing));

	return { start: live.start, stop: live.stop, leased: live.leased, broken: live.broken };
}
