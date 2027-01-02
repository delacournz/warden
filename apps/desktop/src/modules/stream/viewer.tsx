import { getCurrentWindow } from "@tauri-apps/api/window";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as core from "../../core/api/device.api.ts";
import { createDeviceActions, type Orientation } from "../interaction/device-actions.ts";
import type { Size } from "../interaction/geometry.ts";
import { InteractionLayer } from "../interaction/interaction-layer.tsx";
import { actionAvailability } from "../toolbar/availability.ts";
import { Dock } from "../toolbar/dock.tsx";
import { CHROME_HEIGHT, CHROME_WIDTH, screenPadding } from "../toolbar/layout.ts";
import { Titlebar } from "../toolbar/titlebar.tsx";
import { useRecorder } from "../toolbar/use-recorder.ts";
import { useToolsBridge } from "../tools/use-tools-bridge.ts";
import { DemoOrbHint } from "./demo-orb-hint.tsx";
import { DecoderPrompt } from "./native/decoder-prompt.tsx";
import { useDecoder } from "./native/use-decoder.ts";
import { useNativePlace } from "./native/use-native-place.ts";
import { PICTURE_CONTAINER_STYLE, pictureStyle, SCREEN_AREA_STYLE, screenBoxStyle } from "./picture-style.ts";
import type { UseSessionUi } from "./session-ui.ts";
import { StreamState } from "./stream-state.tsx";
import { effectiveAspect, needsRefit } from "./window-fit.ts";

const NOTICE_VISIBLE_MS = 4000;

/** Screen corner radius that echoes the platform's hardware. */
const SCREEN_RADIUS = { ios: "rounded-[26px]", android: "rounded-[16px]" } as const;

/**
 * The app draws the picture under the page (Linux), so the page is see-through where the screen is: the screen box
 * casts the window's background around itself, which the window clips to its own corners, in place of painting one.
 */
const HOLE = {
	drive: "shadow-[0_0_0_1px_color-mix(in_oklab,var(--primary)_50%,transparent),0_0_0_100vmax_var(--background)]",
	watch: "shadow-[0_0_0_1px_var(--border),0_0_0_100vmax_var(--background)]",
} as const;

/** The window's and the screen box's classes: a hole over the app's own picture, else a black screen on the page. */
function surfaces(native: boolean, canDrive: boolean): { window: string; screen: string } {
	if (native) return { window: "overflow-hidden", screen: canDrive ? HOLE.drive : HOLE.watch };
	return { window: "bg-background", screen: `bg-black ring-1 ${canDrive ? "ring-primary/50" : "ring-border"}` };
}

/**
 * Cmd/Ctrl+W closes and Cmd/Ctrl+M minimizes, since an undecorated window has no native menu; Cmd/Ctrl+I shows or
 * hides the Tools panel.
 */
function useWindowShortcuts(close: () => void, minimize: () => void, tools: () => void) {
	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
			const key = event.key.toLowerCase();
			if (key === "w") close();
			else if (key === "m") minimize();
			else if (key === "i") tools();
			else return;
			event.preventDefault();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [close, minimize, tools]);
}

function message(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}

/**
 * The whole window: a rounded surface holding the titlebar, the device screen and the dock of glass
 * capsules under it (`Dock`); the Tools panel is its own window beside this one (`useToolsBridge`). The first frame
 * resizes the window to the device aspect (again on rotation; Rust then holds that ratio through
 * user resizes) and tells the CLI the stream is up. With a view-scope
 * session, or the toggle on watch, the screen is inert; in drive mode it gets a ring, a pointer
 * cursor and the interaction layer, whose device actions go through the session's transports.
 * Non-streaming states are a calm overlay on the screen, and Cmd/Ctrl+W closes while Cmd/Ctrl+M
 * minimizes, since there is no native menu. Everything kind-specific (the stream receiver, the
 * transports, extra overlays, what closing asks) comes from `useSession`, the kind's hook.
 */
export function Viewer<I extends core.ViewerInfo>({ info, useSession }: { info: I; useSession: UseSessionUi<I> }) {
	const [notice, setNotice] = useState<string | null>(null);
	const showNotice = useCallback((text: string) => setNotice(text), []);
	const session = useSession({ info, showNotice });
	const { demo, native, videoRef, canvasRef, status, size, error, noDecoder } = session.stream;
	const { device, live, deviceScreen } = session;
	const [driving, setDriving] = useState(info.scope === "drive");
	const [pinned, setPinned] = useState(false);
	const announced = useRef(false);
	const fitted = useRef<number | null>(null);
	const [orientation, setOrientation] = useState<Orientation>("portrait");
	const [deviceSize, setDeviceSize] = useState<Size | undefined>(undefined);
	const decoder = useDecoder(native, noDecoder);
	const canDrive = info.scope === "drive" && driving && status === "streaming";

	const actions = useMemo(() => createDeviceActions({ device, onError: showNotice, live }), [device, showNotice, live]);

	useEffect(() => {
		if (status !== "streaming") return;
		let cancelled = false;
		deviceScreen()
			.then((screen) => !cancelled && setDeviceSize({ width: screen.width, height: screen.height }))
			.catch(() => undefined);
		return () => {
			cancelled = true;
		};
	}, [status, deviceScreen]);

	useEffect(() => {
		if (!notice) return;
		const timer = setTimeout(() => setNotice(null), NOTICE_VISIBLE_MS);
		return () => clearTimeout(timer);
	}, [notice]);

	useEffect(() => {
		if (!size) return;
		const aspect = effectiveAspect(size, orientation);
		if (needsRefit(fitted.current, aspect)) {
			fitted.current = aspect;
			core.fitWindow(aspect, CHROME_HEIGHT, CHROME_WIDTH).catch(() => undefined);
		}
		if (announced.current) return;
		announced.current = true;
		core.viewerStreaming().catch(() => undefined);
	}, [size, orientation]);

	const close = session.requestClose;
	const minimize = useCallback(() => void getCurrentWindow().minimize(), []);

	const unreachable = error?.code === "UNREACHABLE";
	const availability = actionAvailability(status, unreachable);

	const tools = useToolsBridge({
		info,
		live: session.live,
		liveReady: session.liveReady,
		status,
		unavailable: availability.reason,
		conditions: session.conditions,
		refused: session.conditionsRefused,
		answers: session.answers,
		pinned,
		onError: showNotice,
	});

	const pictureStream = useCallback(() => {
		if (demo) {
			const canvas = canvasRef.current;
			return canvas ? { stream: canvas.captureStream(30), owned: true } : null;
		}
		const source = videoRef.current?.srcObject;
		return source instanceof MediaStream ? { stream: source, owned: false } : null;
	}, [demo, canvasRef, videoRef]);

	const recorder = useRecorder({
		deviceId: info.deviceId,
		stream: pictureStream,
		...(native ? { blocked: "Recording isn't available on Linux yet." } : {}),
		save: session.saveRecording,
		onNotice: showNotice,
	});

	const showsNative = native && size !== null;
	useNativePlace(canvasRef, showsNative, orientation);

	useWindowShortcuts(close, minimize, tools.toggle);

	const run = (action: Promise<unknown>) => action.catch((e: unknown) => showNotice(message(e)));

	const onPinnedChange = (next: boolean) => {
		setPinned(next);
		void run(getCurrentWindow().setAlwaysOnTop(next));
	};

	const surface = surfaces(showsNative, canDrive);

	return (
		<div
			data-picture-hole={showsNative || undefined}
			className={`group/window flex h-svh flex-col rounded-[14px] text-foreground ${surface.window}`}
		>
			<Titlebar
				title={info.title}
				status={status}
				statusDetail={session.statusDetail}
				pinned={pinned}
				onPinnedChange={onPinnedChange}
				lowBalance={session.lowBalance}
				onTopUp={session.onTopUp}
				onMinimize={minimize}
				onClose={close}
			/>
			<div className="min-h-0 flex-1" style={{ padding: screenPadding() }}>
				<div className="flex h-full w-full items-center justify-center" style={SCREEN_AREA_STYLE}>
					<InteractionLayer
						enabled={canDrive && !session.closing && decoder.state.t === "ready"}
						deviceSize={deviceSize}
						orientation={orientation}
						actions={actions}
						className={`relative overflow-hidden ${SCREEN_RADIUS[info.platform]} ${surface.screen}`}
						style={{
							...PICTURE_CONTAINER_STYLE,
							...screenBoxStyle(size ? effectiveAspect(size, orientation) : undefined),
							cursor: canDrive ? "pointer" : "default",
						}}
					>
						{demo || native ? (
							<canvas
								ref={canvasRef}
								{...(native && size ? size : {})}
								className="h-full w-full touch-none select-none object-contain"
								style={pictureStyle(orientation)}
							/>
						) : (
							<video
								ref={videoRef}
								className="h-full w-full touch-none select-none object-contain"
								style={pictureStyle(orientation)}
								autoPlay
								muted
								playsInline
							/>
						)}
						{demo && size && <DemoOrbHint size={size} />}
						<StreamState status={status} unreachable={unreachable} />
						{decoder.state.t === "missing" && (
							<DecoderPrompt state={decoder.state} onInstall={decoder.install} onCheck={decoder.check} />
						)}
						{session.overlays}
						{notice && (
							<p
								role="alert"
								className="pointer-events-none absolute inset-x-3 bottom-3 rounded-lg border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-md/5"
							>
								{notice}
							</p>
						)}
					</InteractionLayer>
				</div>
			</div>
			<Dock
				scope={info.scope}
				driving={driving}
				onDrivingChange={setDriving}
				availability={availability}
				actions={actions}
				canRotate={session.liveReady}
				orientation={orientation}
				onOrientationChange={setOrientation}
				onOpenUrl={(url) => void run(device.openUrl(url))}
				onScreenshot={() => void run(device.screenshot())}
				recorder={recorder}
				tools={tools}
			/>
		</div>
	);
}
