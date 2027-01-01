import type { Orientation } from "@delacour/warden-embed/input-frame";
import {
	Camera,
	DeviceRotate,
	Eye,
	HandPointing,
	House,
	Record,
	SlidersHorizontal,
	Stop,
	Vibrate,
} from "@phosphor-icons/react";
import type { ReactNode } from "react";
import type { Scope } from "../../core/api/device.api.ts";
import type { DeviceActions } from "../interaction/device-actions.ts";
import type { Availability } from "./availability.ts";
import { HintSideContext, IconButton, IconToggle } from "./icon-button.tsx";
import { ACTIONBAR_HEIGHT, CAPSULE_HEIGHT, DOCK_PADDING } from "./layout.ts";
import { OpenUrlAction } from "./open-url-action.tsx";
import { formatElapsed } from "./recorder.ts";
import { shortcutLabel } from "./shortcut.ts";
import type { Recorder } from "./use-recorder.ts";

export const ROTATE_UNAVAILABLE_REASON = "Needs live input (coming soon)";

type DockProps = {
	scope: Scope;
	driving: boolean;
	onDrivingChange: (driving: boolean) => void;
	availability: Availability;
	actions: DeviceActions;
	/** whether a live input path can rotate the device; false keeps Rotate visible but disabled */
	canRotate: boolean;
	orientation: Orientation;
	onOrientationChange: (orientation: Orientation) => void;
	onOpenUrl: (url: string) => void;
	onScreenshot: () => void;
	recorder: Recorder;
	tools: { open: boolean; changed: number; toggle: () => void };
};

/** One cluster of the dock: a glass capsule the window drag passes around, never through. */
function Capsule({ children }: { children: ReactNode }) {
	return (
		<div className="glass-capsule flex items-center gap-0.5 rounded-full px-[3px]" style={{ height: CAPSULE_HEIGHT }}>
			{children}
		</div>
	);
}

function RecordButton({ recorder, disabledReason }: { recorder: Recorder; disabledReason: string | null }) {
	const { state, elapsedMs, unsupported, toggle } = recorder;
	if (state.kind === "recording" || state.kind === "saving") {
		return (
			<IconButton
				label={state.kind === "saving" ? "Saving recording…" : "Stop recording"}
				onClick={toggle}
				disabledReason={state.kind === "saving" ? "Saving the recording." : null}
				round
				className="w-auto! gap-1.5 bg-destructive/15! px-2 text-foreground! hover:bg-destructive/25!"
			>
				<span aria-hidden className="rec-dot size-1.5 rounded-full bg-destructive" />
				<span className="font-medium text-[11px] tabular-nums">{formatElapsed(elapsedMs)}</span>
				<Stop weight="fill" className="size-3" />
			</IconButton>
		);
	}
	return (
		<IconButton label="Record screen" onClick={toggle} disabledReason={disabledReason ?? unsupported} round>
			<Record />
		</IconButton>
	);
}

/**
 * The device actions in glass capsules under the screen, grouped by what they act on: the device (home, rotate,
 * screenshot, record), the app (open URL, shake), then the window's own modes (watch/drive, Tools). A view-scope
 * session keeps screenshot, record and Tools. The footer is a drag region; the gaps between capsules drag the
 * window, the capsules never do. Tooltips and the open-URL popover open upwards. The Tools button carries a dot
 * while the lease has changed device conditions (release undoes them).
 */
export function Dock({
	scope,
	driving,
	onDrivingChange,
	availability,
	actions,
	canRotate,
	orientation,
	onOrientationChange,
	onOpenUrl,
	onScreenshot,
	recorder,
	tools,
}: DockProps) {
	const drive = scope === "drive";
	const reason = availability.reason;
	const next: Orientation = orientation === "portrait" ? "landscape" : "portrait";
	const changes = tools.changed > 0 ? ` · ${tools.changed} changed` : "";
	const toolsLabel = `${tools.open ? "Hide device tools" : "Device tools"}${changes} (${shortcutLabel("I")})`;

	return (
		<HintSideContext.Provider value="top">
			<footer
				data-tauri-drag-region
				className="flex shrink-0 cursor-grab select-none items-start justify-center px-2 active:cursor-grabbing"
				style={{ height: ACTIONBAR_HEIGHT, paddingTop: DOCK_PADDING.top, paddingBottom: DOCK_PADDING.bottom }}
			>
				<div
					role="toolbar"
					aria-label="Device actions"
					data-tauri-drag-region
					className="flex items-center gap-1.5 opacity-75 transition-opacity duration-150 group-focus-within/window:opacity-100 group-hover/window:opacity-100 motion-reduce:transition-none"
				>
					<Capsule>
						{drive && (
							<IconButton label="Home" onClick={() => actions.goHome({})} disabledReason={reason} round>
								<House />
							</IconButton>
						)}
						{drive && (
							<IconButton
								label={`Rotate to ${next}`}
								onClick={() => {
									onOrientationChange(next);
									actions.setOrientation({ orientation: next });
								}}
								disabledReason={reason ?? (canRotate ? null : ROTATE_UNAVAILABLE_REASON)}
								round
							>
								<DeviceRotate className={orientation === "landscape" ? "-scale-x-100" : undefined} />
							</IconButton>
						)}
						<IconButton label="Save screenshot" onClick={onScreenshot} disabledReason={reason} round>
							<Camera />
						</IconButton>
						<RecordButton recorder={recorder} disabledReason={reason} />
					</Capsule>
					{drive && (
						<Capsule>
							<OpenUrlAction onOpenUrl={onOpenUrl} disabledReason={reason} />
							<IconButton label="Shake" onClick={() => actions.shake({})} disabledReason={reason} round>
								<Vibrate />
							</IconButton>
						</Capsule>
					)}
					<Capsule>
						{drive && (
							<IconToggle
								label={driving ? "Driving. Switch to watching" : "Watching. Switch to driving"}
								pressed={driving}
								onPressedChange={onDrivingChange}
								disabledReason={reason}
								round
							>
								{driving ? <HandPointing /> : <Eye />}
							</IconToggle>
						)}
						<IconToggle label={toolsLabel} pressed={tools.open} onPressedChange={tools.toggle} round>
							<SlidersHorizontal />
							{tools.changed > 0 && (
								<span
									aria-hidden
									className="absolute top-1 right-1 size-1.5 rounded-full bg-info ring-2 ring-background"
								/>
							)}
						</IconToggle>
					</Capsule>
				</div>
			</footer>
		</HintSideContext.Provider>
	);
}
