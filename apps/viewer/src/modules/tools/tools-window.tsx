import { Spinner } from "@delacournz/apogee/spinner";
import { ArrowCounterClockwise, Info, Warning, X } from "@phosphor-icons/react";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { DeviceConditions } from "../../core/api/conditions.types.ts";
import { HintSideContext, IconButton } from "../toolbar/icon-button.tsx";
import { TITLEBAR_HEIGHT } from "../toolbar/layout.ts";
import { shortcutLabel } from "../toolbar/shortcut.ts";
import { barTitle } from "../toolbar/title.ts";
import { changeSummary, type ToolsIntent } from "./conditions.ts";
import { needsScroll, resizedElsewhere } from "./fit.ts";
import { LocationTile } from "./location-tile.tsx";
import { PermissionsTile } from "./permissions-tile.tsx";
import { A11yToggles, AppearanceTile, TextSizeTile, type TileProps } from "./setting-tiles.tsx";
import { ChangedDot } from "./tiles.tsx";
import { fitTools, listenEffect, onDocked, onState, sendIntent, sendReady, type ToolsState } from "./tools-events.ts";

const closeWindow = () =>
	void getCurrentWebviewWindow()
		.close()
		.catch(() => undefined);

/**
 * Listens for the hub's state, then says it is ready, so the first state can't be missed. Re-sent by the hub on
 * every change while this window is open.
 */
function useToolsState(deviceId: string): ToolsState | null {
	const [state, setState] = useState<ToolsState | null>(null);
	useEffect(() => {
		let unlisten: (() => void) | null = null;
		let gone = false;
		onState(setState)
			.then((fn) => {
				if (gone) return fn();
				unlisten = fn;
				return sendReady(deviceId);
			})
			.catch(() => undefined);
		return () => {
			gone = true;
			unlisten?.();
		};
	}, [deviceId]);
	return state;
}

/**
 * Sizes the window to the panel's natural height. Rust caps it at 90% of the monitor and answers the height the window
 * has; the body scrolls only when that is short (`needsScroll`), so no scrollbar comes and goes while the window
 * catches up. A resize the fit did not make (`resizedElsewhere`) asks again, so a window the OS shortened scrolls.
 */
function useFitToContent() {
	const panel = useRef<HTMLDivElement>(null);
	const scroller = useRef<HTMLDivElement>(null);
	const content = useRef<HTMLDivElement>(null);
	const [scrolls, setScrolls] = useState(false);
	useLayoutEffect(() => {
		const p = panel.current;
		const s = scroller.current;
		const c = content.current;
		if (!p || !s || !c) return;
		let frame = 0;
		let last = 0;
		let applied = 0;
		const fit = (height: number) =>
			fitTools(height).then(
				(got) => {
					applied = got;
					setScrolls(needsScroll(height, got));
				},
				() => undefined
			);
		const measure = () => {
			cancelAnimationFrame(frame);
			frame = requestAnimationFrame(() => {
				const height = Math.ceil(p.offsetHeight - s.clientHeight + c.offsetHeight);
				if (height === last) return;
				last = height;
				void fit(height);
			});
		};
		const onResize = () => {
			if (resizedElsewhere(window.innerHeight, applied)) void fit(last);
		};
		const observer = new ResizeObserver(measure);
		observer.observe(c);
		window.addEventListener("resize", onResize);
		measure();
		return () => {
			cancelAnimationFrame(frame);
			observer.disconnect();
			window.removeEventListener("resize", onResize);
		};
	}, []);
	const overflow = scrolls ? "overflow-y-auto [scrollbar-width:thin]" : "overflow-y-hidden";
	return { panel, scroller, content, overflow };
}

/** Whether Rust has this window docked beside its device window (it opens docked). */
function useDocked(): boolean {
	const [docked, setDocked] = useState(true);
	useEffect(() => listenEffect(() => onDocked(setDocked)), []);
	return docked;
}

/** Keeps the panel on top exactly when its device window is pinned there. */
function usePinnedLike(state: ToolsState | null) {
	const pinned = state?.pinned ?? false;
	useEffect(() => {
		void getCurrentWebviewWindow()
			.setAlwaysOnTop(pinned)
			.catch(() => undefined);
	}, [pinned]);
}

/** Cmd/Ctrl+W and Cmd/Ctrl+I (the dock's shortcut) close the panel, and so does Escape outside a field. */
function useCloseKeys() {
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			const mod = e.metaKey || e.ctrlKey;
			const key = e.key.toLowerCase();
			if (mod && (key === "w" || key === "i")) {
				e.preventDefault();
				closeWindow();
				return;
			}
			if (e.key !== "Escape") return;
			const target = e.target;
			if (target instanceof HTMLInputElement) target.blur();
			else closeWindow();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, []);
}

function Banner({ tone, children }: { tone: "info" | "error"; children: string }) {
	const style = tone === "error" ? "bg-destructive/12 text-destructive-foreground" : "bg-white/5 text-muted-foreground";
	return (
		<p
			role={tone === "error" ? "alert" : "status"}
			className={`flex gap-2 rounded-xl px-2.5 py-2 text-[11px] ${style}`}
		>
			{tone === "error" ? (
				<Warning aria-hidden className="mt-px size-3.5 shrink-0" />
			) : (
				<Info aria-hidden className="mt-px size-3.5 shrink-0" />
			)}
			<span>{children}</span>
		</p>
	);
}

function empty(platform: DeviceConditions["platform"]): DeviceConditions {
	return { platform, a11y: {}, permissions: {}, changed: [], skipped: [] };
}

/**
 * The trust strip: what the lease has changed on the device, which `warden release` undoes, and a reset icon to undo
 * it now (its tooltip opens upwards, the strip is the window's bottom edge). A spinner while a change is in flight.
 */
function TrustStrip({
	state,
	blocked,
	busy,
	send,
}: {
	state: DeviceConditions;
	blocked: string | null;
	busy: boolean;
	send: (i: ToolsIntent) => void;
}) {
	const count = state.changed.length;
	return (
		<HintSideContext.Provider value="top">
			<footer className="flex h-11 shrink-0 items-center gap-2 border-white/6 border-t pr-2 pl-3.5">
				{count > 0 && <ChangedDot />}
				<span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground" aria-live="polite">
					{changeSummary(state.changed)}
				</span>
				{busy && <Spinner aria-label="Applying" className="size-3.5 text-muted-foreground" />}
				<IconButton
					label="Reset all changes now"
					disabledReason={blocked ?? (count === 0 ? "Nothing to reset: the device is as leased" : null)}
					onClick={() => send({ kind: "reset" })}
					round
				>
					<ArrowCounterClockwise />
				</IconButton>
			</footer>
		</HintSideContext.Provider>
	);
}

/**
 * The panel's drag header, built like the device titlebar (`TITLEBAR_HEIGHT`, its padding, title style and quiet
 * icon buttons) so a docked pair reads as one top band. `title` names the device; the panel passes it only when
 * torn off, since docked the device window beside it already says it.
 */
function PanelHeader({ title }: { title: string | null }) {
	return (
		<header
			data-tauri-drag-region
			className="flex shrink-0 cursor-grab select-none items-center gap-2 pr-1.5 pl-3 active:cursor-grabbing"
			style={{ height: TITLEBAR_HEIGHT }}
		>
			<h1 className="pointer-events-none shrink-0 text-xs font-medium text-foreground/90">Conditions</h1>
			<span className="pointer-events-none min-w-0 flex-1 truncate text-[11px] text-muted-foreground">
				{title ?? ""}
			</span>
			<IconButton label={`Close (${shortcutLabel("I")})`} onClick={closeWindow}>
				<X />
			</IconButton>
		</header>
	);
}

/**
 * The Tools window (`tools-<deviceId>`): the device's conditions as Control Center tiles, docked beside the device
 * window or torn off. It owns nothing: it renders the hub's `ToolsState` and sends intents back. Layout, top to
 * bottom: the drag header (the device titlebar's height, padding and title style, so a docked pair shares one top
 * band; torn off, it also names its device), a banner when the panel can't act or the device refused, Appearance
 * (2×2) beside the accessibility switches (2×1 each), Text Size, Location and Permissions (both open in place), then
 * the trust strip.
 */
export function ToolsWindow({ deviceId }: { deviceId: string }) {
	const state = useToolsState(deviceId);
	const { panel, scroller, content, overflow } = useFitToContent();
	const [openTile, setOpenTile] = useState<"location" | "permissions" | null>(null);
	const docked = useDocked();
	usePinnedLike(state);
	useCloseKeys();

	const send = useCallback(
		(intent: ToolsIntent) => void sendIntent(deviceId, intent).catch(() => undefined),
		[deviceId]
	);
	const expand = (tile: "location" | "permissions") => (open: boolean) => setOpenTile(open ? tile : null);

	const conditions = state?.conditions ?? empty(state?.platform ?? "ios");
	const disabled = state === null || state.disabledReason !== null || state.conditions === null;
	const tile: TileProps | null = state && {
		state: conditions,
		platform: state.platform,
		disabled,
		pending: state.pendingKeys,
		send,
	};
	const notice = state?.disabledReason ?? (state && !state.conditions ? "Reading the device's conditions…" : null);

	return (
		<HintSideContext.Provider value="bottom">
			<div
				ref={panel}
				className="tools-root flex h-svh flex-col overflow-hidden rounded-[14px] bg-background text-foreground"
			>
				<PanelHeader title={docked || !state ? null : barTitle(state.title)} />
				<div ref={scroller} className={`min-h-0 flex-1 ${overflow}`}>
					<div ref={content} className="flex flex-col gap-2 px-3 pb-3">
						{notice && <Banner tone="info">{notice}</Banner>}
						{state?.conditions?.error && <Banner tone="error">{state.conditions.error.message}</Banner>}
						{state?.conditions?.skipped.map((s) => (
							<Banner key={s.setting} tone="info">{`${s.setting} skipped: ${s.reason}`}</Banner>
						))}
						{tile && (
							<>
								<div className="grid auto-rows-[60px] grid-cols-4 gap-2">
									<AppearanceTile {...tile} />
									<A11yToggles {...tile} />
								</div>
								<TextSizeTile {...tile} />
								<LocationTile {...tile} open={openTile === "location"} onOpenChange={expand("location")} />
								<PermissionsTile {...tile} open={openTile === "permissions"} onOpenChange={expand("permissions")} />
							</>
						)}
					</div>
				</div>
				<TrustStrip
					state={conditions}
					blocked={disabled ? (notice ?? "Waiting for the device window") : null}
					busy={(state?.pending ?? 0) > 0}
					send={send}
				/>
			</div>
		</HintSideContext.Provider>
	);
}
