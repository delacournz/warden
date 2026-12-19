import { Camera, Eye, HandPointing } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import type { Scope } from "../../core/api/device.api.ts";
import type { Availability } from "./availability.ts";
import { HintSideContext, IconButton, IconToggle } from "./icon-button.tsx";
import { ACTIONBAR_HEIGHT } from "./layout.ts";
import { OpenUrlAction } from "./open-url-action.tsx";

type ActionBarProps = {
	scope: Scope;
	driving: boolean;
	onDrivingChange: (driving: boolean) => void;
	availability: Availability;
	onOpenUrl: (url: string) => void;
	onScreenshot: () => void;
	deviceControls?: ReactNode;
};

/**
 * The device actions, in a bar under the screen: open URL, screenshot, the kind's device controls
 * (home, shake, rotate, location) and the watch/drive toggle. Quiet until the window is hovered or
 * focused. Like the titlebar, the bar is a drag region and its buttons are not; tooltips and the
 * open-URL popover open upwards. A view-scope session gets only the screenshot button.
 */
export function ActionBar({
	scope,
	driving,
	onDrivingChange,
	availability,
	onOpenUrl,
	onScreenshot,
	deviceControls,
}: ActionBarProps) {
	return (
		<HintSideContext.Provider value="top">
			<footer
				data-tauri-drag-region
				className="flex shrink-0 cursor-grab select-none items-center justify-center px-1.5 active:cursor-grabbing"
				style={{ height: ACTIONBAR_HEIGHT }}
			>
				<div
					role="toolbar"
					aria-label="Device actions"
					className="flex cursor-default items-center gap-0.5 opacity-60 transition-opacity duration-150 group-focus-within/window:opacity-100 group-hover/window:opacity-100 motion-reduce:transition-none"
				>
					{scope === "drive" && <OpenUrlAction onOpenUrl={onOpenUrl} disabledReason={availability.reason} />}
					<IconButton label="Save screenshot" onClick={onScreenshot} disabledReason={availability.reason}>
						<Camera />
					</IconButton>
					{scope === "drive" && deviceControls && (
						<>
							<span aria-hidden className="mx-0.5 h-3.5 w-px bg-border" />
							{deviceControls}
						</>
					)}
					{scope === "drive" && (
						<>
							<span aria-hidden className="mx-0.5 h-3.5 w-px bg-border" />
							<IconToggle
								label={driving ? "Driving. Switch to watching" : "Watching. Switch to driving"}
								pressed={driving}
								onPressedChange={onDrivingChange}
								disabledReason={availability.reason}
							>
								{driving ? <HandPointing /> : <Eye />}
							</IconToggle>
						</>
					)}
				</div>
			</footer>
		</HintSideContext.Provider>
	);
}
