import { Tooltip, TooltipContent, TooltipTrigger } from "@delacournz/apogee/tooltip";
import { Coins, Minus, PushPin, X } from "@phosphor-icons/react";
import type { StreamStatus } from "../stream/stream-session.ts";
import { IconButton, IconToggle } from "./icon-button.tsx";
import { TITLEBAR_HEIGHT } from "./layout.ts";
import { barTitle } from "./title.ts";

const STATUS = {
	connecting: { dot: "bg-warning animate-pulse motion-reduce:animate-none", label: "Connecting" },
	reconnecting: { dot: "bg-warning animate-pulse motion-reduce:animate-none", label: "Retrying" },
	streaming: { dot: "bg-success", label: "Live" },
	expired: { dot: "bg-muted-foreground", label: "Expired" },
	stopped: { dot: "bg-muted-foreground", label: "Stopped" },
} as const satisfies Record<StreamStatus, { dot: string; label: string }>;

type TitlebarProps = {
	title: string;
	status: StreamStatus;
	/** connection detail for the status tooltip (fps, round trip, bitrate, path); null for none */
	statusDetail?: string | null;
	pinned: boolean;
	onPinnedChange: (pinned: boolean) => void;
	lowBalance: boolean;
	onTopUp: () => void;
	onMinimize: () => void;
	onClose: () => void;
};

/**
 * The bar that replaces the native title bar. The bar and its non-interactive children carry
 * `data-tauri-drag-region` (children are `pointer-events-none` so presses fall through to the bar)
 * and show a grab cursor, while the buttons keep the default one. Layout: device title, connection
 * dot and label (hover or focus it for the kind's connection detail, e.g. fps, round trip, bitrate and path, kept
 * off the picture), a quiet low-balance badge (click to top up) when the session kind reports one, then
 * the window controls (keep on top, minimize, close). The device actions live in `Dock`, under
 * the screen.
 */
export function Titlebar({
	title,
	status,
	statusDetail = null,
	pinned,
	onPinnedChange,
	lowBalance,
	onTopUp,
	onMinimize,
	onClose,
}: TitlebarProps) {
	const state = STATUS[status];

	return (
		<header
			data-tauri-drag-region
			className="relative z-10 flex shrink-0 cursor-grab select-none items-center gap-1 pr-1.5 pl-3 active:cursor-grabbing"
			style={{ height: TITLEBAR_HEIGHT }}
		>
			<h1 className="pointer-events-none min-w-0 flex-1 truncate text-xs font-medium text-foreground/90" title={title}>
				{barTitle(title)}
			</h1>
			{statusDetail ? (
				<Tooltip>
					<TooltipTrigger
						render={
							<button
								type="button"
								aria-label={`${state.label}: ${statusDetail}`}
								className="flex shrink-0 cursor-default items-center gap-1.5 rounded-sm pr-1 text-[11px] text-muted-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring"
							/>
						}
					>
						<span className={`size-1.5 rounded-full ${state.dot}`} />
						<span>{state.label}</span>
					</TooltipTrigger>
					<TooltipContent side="bottom" className="font-mono tabular-nums">
						{statusDetail}
					</TooltipContent>
				</Tooltip>
			) : (
				<div className="pointer-events-none flex shrink-0 items-center gap-1.5 pr-1 text-[11px] text-muted-foreground">
					<span className={`size-1.5 rounded-full ${state.dot}`} />
					<span>{state.label}</span>
				</div>
			)}
			{lowBalance && (
				<button
					type="button"
					onClick={onTopUp}
					className="flex shrink-0 cursor-default items-center gap-1 rounded-full bg-warning/15 px-2 py-0.5 text-[11px] text-warning-foreground hover:bg-warning/25"
				>
					<Coins size={12} />
					Low balance · top up
				</button>
			)}
			<span aria-hidden className="pointer-events-none mx-1 h-3.5 w-px bg-border" data-tauri-drag-region />
			<div role="toolbar" aria-label="Window controls" className="flex cursor-default items-center gap-0.5">
				<IconToggle label={pinned ? "Unpin from top" : "Keep on top"} pressed={pinned} onPressedChange={onPinnedChange}>
					<PushPin />
				</IconToggle>
				<IconButton label="Minimize" onClick={onMinimize}>
					<Minus />
				</IconButton>
				<IconButton label="Close" onClick={onClose} destructive>
					<X />
				</IconButton>
			</div>
		</header>
	);
}
