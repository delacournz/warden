import { getCurrentWindow } from "@tauri-apps/api/window";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as core from "../../core/api/device.api.ts";
import { createDeviceActions, type Orientation } from "../interaction/device-actions.ts";
import type { Size } from "../interaction/geometry.ts";
import { InteractionLayer } from "../interaction/interaction-layer.tsx";
import { ActionBar } from "../toolbar/action-bar.tsx";
import { actionAvailability } from "../toolbar/availability.ts";
import { DeviceControls } from "../toolbar/device-controls.tsx";
import { CHROME_HEIGHT, CHROME_WIDTH, screenPadding } from "../toolbar/layout.ts";
import { Titlebar } from "../toolbar/titlebar.tsx";
import { DemoOrbHint } from "./demo-orb-hint.tsx";
import { PICTURE_CONTAINER_STYLE, pictureStyle, SCREEN_AREA_STYLE, screenBoxStyle } from "./picture-style.ts";
import type { UseSessionUi } from "./session-ui.ts";
import { StreamState } from "./stream-state.tsx";
import { effectiveAspect, needsRefit } from "./window-fit.ts";

const NOTICE_VISIBLE_MS = 4000;

/** Screen corner radius that echoes the platform's hardware. */
const SCREEN_RADIUS = { ios: "rounded-[26px]", android: "rounded-[16px]" } as const;

/** Cmd/Ctrl+W closes and Cmd/Ctrl+M minimizes, since an undecorated window has no native menu. */
function useWindowShortcuts(close: () => void, minimize: () => void) {
	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
			const key = event.key.toLowerCase();
			if (key === "w") close();
			else if (key === "m") minimize();
			else return;
			event.preventDefault();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [close, minimize]);
}

function message(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}

/**
 * The whole window: a rounded surface holding the titlebar, the device screen and the action bar
 * under it. The first frame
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
	const { demo, videoRef, canvasRef, status, size, error } = session.stream;
	const { device, live, deviceScreen } = session;
	const [driving, setDriving] = useState(info.scope === "drive");
	const [pinned, setPinned] = useState(false);
	const announced = useRef(false);
	const fitted = useRef<number | null>(null);
	const [orientation, setOrientation] = useState<Orientation>("portrait");
	const [deviceSize, setDeviceSize] = useState<Size | undefined>(undefined);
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

	useWindowShortcuts(close, minimize);

	const run = (action: Promise<unknown>) => action.catch((e: unknown) => showNotice(message(e)));

	const onPinnedChange = (next: boolean) => {
		setPinned(next);
		void run(getCurrentWindow().setAlwaysOnTop(next));
	};

	const unreachable = error?.code === "UNREACHABLE";
	const availability = actionAvailability(status, unreachable);
	const ring = canDrive ? "ring-1 ring-primary/50" : "ring-1 ring-border";

	return (
		<div className="group/window flex h-svh flex-col rounded-[14px] bg-background text-foreground">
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
						enabled={canDrive}
						deviceSize={deviceSize}
						orientation={orientation}
						actions={actions}
						className={`relative overflow-hidden bg-black ${SCREEN_RADIUS[info.platform]} ${ring}`}
						style={{
							...PICTURE_CONTAINER_STYLE,
							...screenBoxStyle(size ? effectiveAspect(size, orientation) : undefined),
							cursor: canDrive ? "pointer" : "default",
						}}
					>
						{demo ? (
							<canvas
								ref={canvasRef}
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
			<ActionBar
				scope={info.scope}
				driving={driving}
				onDrivingChange={setDriving}
				availability={availability}
				onOpenUrl={(url) => void run(device.openUrl(url))}
				onScreenshot={() => void run(device.screenshot())}
				deviceControls={
					<DeviceControls
						actions={actions}
						disabledReason={availability.reason}
						canRotate={session.liveReady}
						orientation={orientation}
						onOrientationChange={setOrientation}
					/>
				}
			/>
		</div>
	);
}
