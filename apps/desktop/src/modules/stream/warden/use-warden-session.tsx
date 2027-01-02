import { useCallback, useMemo, useRef, useState } from "react";
import type { DeviceConditions } from "../../../core/api/conditions.types.ts";
import { DeviceError, type InputFrame, type ViewerInfo } from "../../../core/api/device.api.ts";
import type { LiveInput } from "../../interaction/device-actions.ts";
import type { Size } from "../../interaction/geometry.ts";
import { type Answers, createAnswers } from "../../tools/answers.ts";
import type { OnShutDown } from "../close-copy.ts";
import { createNativePeer } from "../native/native-peer.ts";
import type { SessionArgs, SessionUi } from "../session-ui.ts";
import { onShowing, type SessionHooks, type StartSession } from "../stream-session.ts";
import { useClosePrompt } from "../use-close-prompt.tsx";
import { useDeviceStream } from "../use-device-stream.ts";
import { createWardenDevice } from "./device.ts";
import { decodedRate, hudLine } from "./hud.ts";
import { createWardenPeer, type WardenPeer } from "./peer.ts";
import { createScreenshotRequests, type ScreenshotRequests, screenshotName } from "./screenshot.ts";
import { type Inbound, type PublisherStats, parseInbound } from "./signal.ts";
import { closeWindow, saveRecording, saveScreenshot, signal, subscribe } from "./warden.api.ts";

const STATS_MS = 1000;

/** Frame types an older `__device-stream` refuses as "not an input this device takes". */
const CONDITION_FRAMES: ReadonlySet<string> = new Set(["condition", "conditionsQuery", "conditionsReset"]);

/** Everything one page load's stream shares with the hook: the peer, the picture and the device's size. */
type Live = {
	peer: WardenPeer | null;
	video: HTMLVideoElement | null;
	screen: Promise<Size>;
	setScreen: (size: Size) => void;
};

function deferredScreen(): Pick<Live, "screen" | "setScreen"> {
	let setScreen: (size: Size) => void = () => undefined;
	const screen = new Promise<Size>((resolve) => {
		setScreen = resolve;
	});
	return { screen, setScreen };
}

/** The picture as a PNG, from the `<video>` the stream plays into. */
async function grab(video: HTMLVideoElement | null): Promise<Uint8Array> {
	if (!video || video.videoWidth === 0) throw new DeviceError("NO_FRAME", "no picture yet");
	const canvas = document.createElement("canvas");
	canvas.width = video.videoWidth;
	canvas.height = video.videoHeight;
	canvas.getContext("2d")?.drawImage(video, 0, 0);
	const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
	if (!blob) throw new DeviceError("NO_FRAME", "could not encode the picture");
	return new Uint8Array(await blob.arrayBuffer());
}

type Callbacks = {
	hooks: SessionHooks;
	live: Live;
	showNotice: (text: string) => void;
	setStats: (s: PublisherStats) => void;
	setLiveReady: (ready: boolean) => void;
	screenshots: ScreenshotRequests;
	setConditions: (c: DeviceConditions) => void;
	answers: Answers;
	setRefused: (refused: boolean) => void;
	setEffect: (effect: OnShutDown) => void;
};

/** One line from the publisher (or `__device-stream`), on the window. */
function onLine(line: Inbound, cb: Callbacks) {
	const { hooks, live } = cb;
	switch (line.t) {
		case "offer":
		case "candidate":
		case "end-of-candidates":
			live.peer?.handle(line);
			return;
		case "state":
			if (line.state === "disconnected") hooks.onStatus("reconnecting");
			if (line.state === "failed") {
				hooks.onError({ code: "UNREACHABLE", message: "the stream's connection failed" });
				hooks.onStatus("reconnecting");
			}
			if (line.state === "closed") hooks.onStatus("stopped");
			return;
		case "stats":
			cb.setStats(line);
			return;
		case "screen":
			live.setScreen({ width: line.width, height: line.height });
			return;
		case "stays-running":
			cb.setEffect({ kind: "stays", reason: line.reason });
			return;
		case "shutdown-deletes":
			cb.setEffect({ kind: "deletes" });
			return;
		case "conditions":
			cb.setRefused(false);
			cb.setConditions(line.conditions);
			cb.answers.publish(line.conditions);
			return;
		case "input-error":
			if (CONDITION_FRAMES.has(line.type)) cb.setRefused(true);
			else cb.showNotice(`${line.type}: ${line.message}`);
			return;
		case "screenshot":
			cb.screenshots.accept(line);
			return;
		case "error":
			cb.showNotice(line.message);
			hooks.onError({ code: line.code, message: line.message });
	}
}

/**
 * The `warden` kind's session: the webview answers `warden-stream`'s offer (signalling relayed by Rust from the CLI's
 * `__device-stream`), plays the track into the window's `<video>` (on Linux the app is the peer and draws the video
 * itself: `native/native-peer.ts`), and sends input frames on the publisher's data
 * channels. The status tooltip in the titlebar shows the publisher's `stats` with this window's decoded frame rate. Closing the window asks
 * whether to keep the device running or shut it down; the CLI acts on the answer.
 */
export function useWardenSession({ info, showNotice }: SessionArgs<ViewerInfo>): SessionUi {
	const live = useRef<Live>({ peer: null, video: null, ...deferredScreen() }).current;
	const [liveReady, setLiveReady] = useState(false);
	const [stats, setStats] = useState<PublisherStats | null>(null);
	const [decoded, setDecoded] = useState<number | undefined>(undefined);
	const [conditions, setConditions] = useState<DeviceConditions | null>(null);
	const [answers] = useState(createAnswers);
	const [refused, setRefused] = useState(false);
	const [effect, setEffect] = useState<OnShutDown>();
	const [screenshots] = useState(() =>
		createScreenshotRequests({
			send: async (id) => {
				if (!live.peer?.sendFrame({ type: "screenshot", id })) {
					throw new DeviceError("NO_INPUT", "the stream isn't connected yet");
				}
			},
		})
	);
	const callbacks = useRef({
		showNotice,
		setStats,
		setLiveReady,
		setDecoded,
		screenshots,
		setConditions,
		setRefused,
		setEffect,
		answers,
	});
	callbacks.current = {
		showNotice,
		setStats,
		setLiveReady,
		setDecoded,
		screenshots,
		setConditions,
		setRefused,
		setEffect,
		answers,
	};

	const start: StartSession = useCallback(
		(target, hooks) => {
			const video = target.kind === "video" ? target.video : null;
			let stopped = false;
			let sample: { framesDecoded: number; timestamp: number } | undefined;
			const early: Inbound[] = [];
			live.video = video;
			hooks.onStatus("connecting");
			const cb = (): Callbacks => ({ hooks, live, ...callbacks.current });
			const stopListening = onShowing(target, () => {
				hooks.onError(null);
				hooks.onStatus("streaming");
			});
			const poll = setInterval(async () => {
				const report = await live.peer?.getStats().catch(() => undefined);
				report?.forEach((s: unknown) => {
					const r = s as { type?: string; kind?: string; framesDecoded?: number; timestamp?: number };
					if (r.type !== "inbound-rtp" || r.kind !== "video" || r.framesDecoded === undefined) return;
					const next = { framesDecoded: r.framesDecoded, timestamp: r.timestamp ?? performance.now() };
					const rate = decodedRate(sample, next);
					sample = next;
					if (rate !== undefined) callbacks.current.setDecoded(rate);
				});
			}, STATS_MS);
			// StrictMode mounts, cleans up and mounts again in one go: only a mount still live a tick later subscribes,
			// so the window never answers the one offer twice.
			const begin = setTimeout(() => {
				if (stopped) return;
				subscribe((raw) => {
					const line = parseInbound(raw);
					if (stopped || !line) return;
					if (live.peer) onLine(line, cb());
					else early.push(line);
				})
					.then(({ iceServers }) => {
						if (stopped) return;
						live.peer = createWardenPeer({
							iceServers,
							send: (line) => void signal(line).catch(() => undefined),
							...(video ? {} : { createPeer: createNativePeer }),
							onTrack: (stream) => {
								if (!video) return;
								video.srcObject = stream;
								void video.play().catch(() => undefined);
							},
							onState: () => undefined,
							onInputReady: (ready) => callbacks.current.setLiveReady(ready),
							onError: (message) => callbacks.current.showNotice(message),
						});
						for (const line of early.splice(0)) onLine(line, cb());
					})
					.catch((e: unknown) => hooks.onError({ code: "SUBSCRIBE", message: String(e) }));
			}, 0);
			return () => {
				stopped = true;
				clearTimeout(begin);
				clearInterval(poll);
				stopListening();
				callbacks.current.screenshots.cancel();
				live.peer?.close();
				live.peer = null;
				if (video) video.srcObject = null;
				callbacks.current.setLiveReady(false);
			};
		},
		[live]
	);

	const stream = useDeviceStream(true, start);

	const liveInput: LiveInput = useMemo(
		() => ({
			ready: () => live.peer?.inputReady() ?? false,
			send: async (frame: InputFrame) => {
				if (!live.peer?.sendFrame(frame)) throw new DeviceError("NO_INPUT", "the stream isn't connected yet");
			},
		}),
		[live]
	);

	const device = useMemo(
		() =>
			createWardenDevice({
				send: liveInput.send,
				screenshot: async () => {
					const { png, note } = await screenshots.request().then(
						(native) => ({ png: native, note: "" }),
						async (e: unknown) => ({
							png: await grab(live.video),
							note: ` (the stream's frame: ${e instanceof Error ? e.message : String(e)})`,
						})
					);
					const path = await saveScreenshot(png, screenshotName(info.title, new Date()));
					if (path) callbacks.current.showNotice(`Saved ${path}${note}`);
					return path;
				},
			}),
		[liveInput, live, info.title, screenshots]
	);

	const deviceScreen = useCallback(() => live.screen, [live]);
	const { requestClose, closing, overlay } = useClosePrompt({
		asks: true,
		close: closeWindow,
		showNotice,
		...(effect ? { effect } : {}),
	});
	const onTopUp = useCallback(() => undefined, []);

	return {
		stream,
		device,
		live: liveInput,
		liveReady,
		deviceScreen,
		lowBalance: false,
		onTopUp,
		requestClose,
		closing,
		statusDetail: stats && stream.status === "streaming" ? hudLine(stats, decoded) : null,
		overlays: overlay,
		conditions,
		conditionsRefused: refused,
		answers,
		saveRecording,
	};
}
