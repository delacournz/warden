/** The device view's page: binds `createDeviceView` to the DOM and to the host over the MCP Apps bridge. */
import {
	App,
	applyDocumentTheme,
	applyHostStyleVariables,
	type McpUiDisplayMode,
	type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";
import { type FramePictures, VIEW_TOOLS, type ViewChoice } from "../device-view";
import type { DisplayOrientation } from "../geometry";
import { createPlayer, type Player } from "../player";
import { createTextBatcher } from "../text-batcher";
import { classifyTypingKey, TYPING_BUFFER_MS } from "../typing-keys";
import { createDeviceView, type Picture, type ViewState, type ViewTransport } from "./controller";
import { replyOf, startOf, type ToolReply } from "./tool-replies";
import { createTouch, type Placement, placementOf } from "./touch";
import { wordsFor } from "./words";

const byId = <T extends Element = HTMLElement>(id: string) => document.getElementById(id) as unknown as T;
const root = byId("view");
const device = byId("device");
const canvas = byId<HTMLCanvasElement>("screen");
const notice = byId("notice");
const title = byId("title");
const detail = byId("detail");
const choices = byId("choices");
const action = byId<HTMLButtonElement>("action");
const bar = byId("bar");
const nameLine = byId("name");
const note = byId("note");
const home = byId<HTMLButtonElement>("home");
const rotate = byId<HTMLButtonElement>("rotate");
const type = byId<HTMLButtonElement>("type");
const expand = byId<HTMLButtonElement>("expand");

const PLATFORM_NAMES = { ios: "iOS", android: "Android" } as const;
const NOTE_MS = 4_000;

const app = new App({ name: "warden-device-view", version: "1" }, { availableDisplayModes: ["inline", "fullscreen"] });

const call =
	(name: string) =>
	async <T>(args: Record<string, unknown>) =>
		replyOf<T>((await app.callServerTool({ name, arguments: args })) as ToolReply);

const transport: ViewTransport = {
	list: call(VIEW_TOOLS.list),
	open: call(VIEW_TOOLS.open),
	frames: call(VIEW_TOOLS.frames),
	input: call(VIEW_TOOLS.input),
	close: ({ token, sessionId }) => call(VIEW_TOOLS.close)({ token, sessionId }),
};

let state: ViewState = { kind: "connecting" };
let orientation: DisplayOrientation = "portrait";
/** which way the iPhone app in front draws itself, while the server says */
let drawn: DisplayOrientation | undefined;
/** a new stream's phone may be turned already: its first `drawn` decides, unless the user pressed Rotate before it */
let adoptTurn = false;
let typing = false;
let player: Player | undefined;
let stillTurn = 0;
let noteTimer: ReturnType<typeof setTimeout> | undefined;

/** the line under the name: a passing remark, else what is always true of this picture */
const say = (text?: string) => {
	clearTimeout(noteTimer);
	const lasting = state.kind === "live" && state.stills ? "Still pictures: this app can't play video" : "";
	note.textContent = text ?? (typing ? "Typing on the device. Esc to stop" : lasting);
	if (text !== undefined) noteTimer = setTimeout(() => say(), NOTE_MS);
};

const picture = () => ({ width: canvas.width, height: canvas.height });
/** a device whose frame stays upright while its content turns: the picture is turned to match */
const turned = () => orientation === "landscape" && canvas.height > canvas.width;

const layout = () => {
	const { width, height } = picture();
	if (width === 0 || height === 0) return;
	device.toggleAttribute("data-turned", turned());
	device.style.setProperty("--aspect", String(turned() ? height / width : width / height));
};
new MutationObserver(layout).observe(canvas, { attributes: true, attributeFilter: ["width", "height"] });

const playUnits = (pictures: Extract<FramePictures, { kind: "units" }>, fresh: boolean) => {
	if (fresh || player === undefined) {
		player?.close();
		const made = createPlayer(canvas, {
			onNeedKeyframe: () => view.needKeyframe(),
			onError: (message) => console.warn(`device view: ${message}`),
		});
		player = made.success ? made.data : undefined;
	}
	player?.push(pictures.units);
};

const drawStill = async ({ mime, data }: Extract<FramePictures, { kind: "still" }>) => {
	const turn = ++stillTurn;
	const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
	const bitmap = await createImageBitmap(new Blob([bytes], { type: mime })).catch(() => undefined);
	if (bitmap === undefined) return;
	if (turn === stillTurn) {
		canvas.width = bitmap.width;
		canvas.height = bitmap.height;
		canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
	}
	bitmap.close();
};

const setTyping = (on: boolean) => {
	typing = on && state.kind === "live";
	type.setAttribute("aria-pressed", String(typing));
	canvas.tabIndex = state.kind === "live" ? 0 : -1;
	if (typing) canvas.focus({ preventScroll: true });
	say();
};

const choiceButton = ({ name, platform }: ViewChoice, index: number) => {
	const button = document.createElement("button");
	const label = document.createElement("span");
	const kind = document.createElement("span");
	button.type = "button";
	button.className = "choice";
	label.textContent = name;
	kind.textContent = PLATFORM_NAMES[platform];
	button.append(label, kind);
	button.onclick = () => view.choose(index);
	return button;
};

const render = (next: ViewState) => {
	state = next;
	if (next.kind === "connecting") {
		drawn = undefined;
		adoptTurn = true;
	}
	root.dataset.state = next.kind;
	const words = wordsFor(next);
	notice.hidden = words === undefined;
	title.textContent = words?.title ?? "";
	detail.textContent = words?.detail ?? "";
	detail.hidden = words?.detail === undefined;
	action.textContent = words?.action ?? "";
	action.hidden = words?.action === undefined;
	choices.hidden = next.kind !== "choosing";
	choices.replaceChildren(...(next.kind === "choosing" ? next.devices.map(choiceButton) : []));
	const live = next.kind === "live";
	if (live) {
		nameLine.textContent = next.name;
		canvas.setAttribute("aria-label", `${next.name}, live ${PLATFORM_NAMES[next.platform]} screen`);
	}
	bar.hidden = !live && next.kind !== "paused";
	for (const button of [home, rotate, type]) button.disabled = !live;
	if (!live) player = closed(player);
	setTyping(typing && live);
};

/** Paused keeps its player: the stream goes on where it was. */
const closed = (playing: Player | undefined): Player | undefined => {
	if (state.kind === "paused") return playing;
	playing?.close();
	return undefined;
};

const view = createDeviceView({
	transport,
	viewer: crypto.randomUUID(),
	video: typeof VideoDecoder === "function",
	show: ({ fresh, ...pictures }: Picture) =>
		pictures.kind === "units" ? playUnits(pictures, fresh) : void drawStill(pictures),
	onState: render,
	turned: () => orientation === "landscape",
	onDrawn: (way) => {
		drawn = way;
		if (adoptTurn && way === "landscape") orientation = way;
		adoptTurn = false;
		layout();
	},
	onRefused: (message) => say(message),
});

const place = (): Placement | undefined => {
	if (state.kind !== "live" || canvas.width === 0) return undefined;
	const { left, top, width, height } = device.getBoundingClientRect();
	return placementOf({
		box: { left, top, width, height },
		picture: picture(),
		device: state.screen,
		platform: state.platform,
		turned: turned(),
		drawn,
	});
};
const touch = createTouch({ place, send: (frame) => view.send(frame) });

canvas.addEventListener("pointerdown", (event) => {
	if (event.button !== 0 || !touch.down(event.pointerId, event.clientX, event.clientY)) return;
	canvas.setPointerCapture(event.pointerId);
});
canvas.addEventListener("pointermove", (event) => touch.move(event.pointerId, event.clientX, event.clientY));
canvas.addEventListener("pointerup", (event) => touch.up(event.pointerId, event.clientX, event.clientY));
canvas.addEventListener("pointercancel", (event) => touch.cancel(event.pointerId));
canvas.addEventListener("contextmenu", (event) => event.preventDefault());

const text = createTextBatcher({
	send: (typed) => view.send({ type: "input", text: typed }),
	delayMs: TYPING_BUFFER_MS,
	setTimer: (run, ms) => setTimeout(run, ms),
	clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
});
canvas.addEventListener("keydown", (event) => {
	if (!typing) {
		if (event.key !== "Enter") return;
		event.preventDefault();
		setTyping(true);
		return;
	}
	const pressed = classifyTypingKey(event);
	// a paste comes as its own event, with the text
	if (pressed === null || pressed.kind === "paste") return;
	event.preventDefault();
	if (pressed.kind === "text") return text.push(pressed.text);
	text.flush();
	if (pressed.kind === "key") return view.send({ type: "key", key: pressed.key });
	setTyping(false);
	type.focus();
});
document.addEventListener("paste", (event) => {
	if (!typing || document.activeElement !== canvas) return;
	event.preventDefault();
	const pasted = event.clipboardData?.getData("text/plain") ?? "";
	if (pasted !== "") view.send({ type: "input", text: pasted, paste: true });
});

home.onclick = () => view.send({ type: "goHome" });
rotate.onclick = () => {
	orientation = orientation === "portrait" ? "landscape" : "portrait";
	adoptTurn = false;
	view.send({ type: "orientation", orientation });
	layout();
};
type.onclick = () => setTyping(!typing);
action.onclick = () => view.act();

let mode: McpUiDisplayMode = "inline";
expand.onclick = async () => {
	const wanted = mode === "fullscreen" ? "inline" : "fullscreen";
	const answer = await app.requestDisplayMode({ mode: wanted }).catch(() => undefined);
	if (answer === undefined) return say("This app keeps the view inline");
	setMode(answer.mode);
};
const setMode = (next: McpUiDisplayMode) => {
	mode = next;
	const full = next === "fullscreen";
	document.documentElement.dataset.mode = next;
	expand.setAttribute("aria-pressed", String(full));
	expand.title = full ? "Leave full screen" : "Full screen";
};

const onContext = (context: McpUiHostContext) => {
	if (context.theme !== undefined) applyDocumentTheme(context.theme);
	if (context.styles?.variables !== undefined) applyHostStyleVariables(context.styles.variables);
	if (context.availableDisplayModes !== undefined) {
		expand.hidden = !context.availableDisplayModes.includes("fullscreen");
	}
	if (context.displayMode !== undefined) setMode(context.displayMode);
	const style = document.documentElement.style;
	const size = context.containerDimensions;
	const room = size === undefined ? undefined : "height" in size ? size.height : size.maxHeight;
	if (typeof room === "number") style.setProperty("--room", `${room}px`);
	for (const side of ["top", "right", "bottom", "left"] as const) {
		const inset = context.safeAreaInsets?.[side];
		if (inset !== undefined) style.setProperty(`--inset-${side}`, `${inset}px`);
	}
};

let onScreen = false;
const look = () => view.setVisible(onScreen && document.visibilityState === "visible");
new IntersectionObserver((entries) => {
	onScreen = entries.at(-1)?.isIntersecting ?? false;
	look();
}).observe(root);
document.addEventListener("visibilitychange", look);

app.ontoolresult = (result) => {
	const start = startOf(result as ToolReply);
	if (start.success) view.start(start.data);
	else view.refuse(start.error);
};
app.ontoolcancelled = () => view.refuse("The call was cancelled.");
app.onhostcontextchanged = onContext;
app.onteardown = async () => {
	await view.dispose();
	return {};
};
void app.connect().then(
	() => onContext(app.getHostContext() ?? {}),
	(error: unknown) => view.refuse(error instanceof Error ? error.message : "The app did not answer the view.")
);
