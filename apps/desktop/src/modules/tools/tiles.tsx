import { CaretDown } from "@phosphor-icons/react";
import { type ReactNode, useId } from "react";

/** The blue "changed on this lease" mark: release undoes what carries it. */
export function ChangedDot({ className = "" }: { className?: string }) {
	return <span aria-hidden className={`size-1.5 shrink-0 rounded-full bg-info ${className}`} />;
}

/** The round icon well of a tile: filled with the foreground when its setting is on, like Control Center. */
export function IconWell({ on, children, size = "md" }: { on: boolean; children: ReactNode; size?: "sm" | "md" }) {
	const dims = size === "sm" ? "size-7 [&_svg]:size-3.5" : "size-8 [&_svg]:size-4";
	const tone = on ? "bg-foreground text-background" : "bg-white/10 text-foreground";
	return (
		<span
			aria-hidden
			className={`flex shrink-0 items-center justify-center rounded-full transition-colors duration-150 motion-reduce:transition-none ${dims} ${tone}`}
		>
			{children}
		</span>
	);
}

type ToggleTileProps = {
	label: string;
	icon: ReactNode;
	on: boolean;
	pending: boolean;
	disabled: boolean;
	onToggle: (next: boolean) => void;
};

/**
 * A 2×1 switch tile: the icon well, then a label of up to two lines. The whole tile is the switch, filled like
 * Control Center's when on.
 */
export function ToggleTile({ label, icon, on, pending, disabled, onToggle }: ToggleTileProps) {
	return (
		<button
			type="button"
			role="switch"
			aria-checked={on}
			aria-label={label}
			disabled={disabled}
			onClick={() => onToggle(!on)}
			className={`glass-tile col-span-2 flex items-center gap-2 rounded-[18px] pr-2 pl-2 text-left outline-none transition-[background-color,opacity] duration-150 hover:bg-white/10 focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-45 motion-reduce:transition-none ${pending ? "tile-pending" : ""}`}
		>
			<IconWell on={on}>{icon}</IconWell>
			<span className="line-clamp-2 min-w-0 text-[11px] leading-[1.2] text-foreground/90">{label}</span>
		</button>
	);
}

type ExpandTileProps = {
	icon: ReactNode;
	title: string;
	summary: string;
	active: boolean;
	changed: boolean;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	children: ReactNode;
};

/**
 * A full-width tile that opens in place (Control Center's module expansion): a header row with the icon well,
 * title, one-line summary and a caret; the body shows under it. The window refits to the new height.
 */
export function ExpandTile({ icon, title, summary, active, changed, open, onOpenChange, children }: ExpandTileProps) {
	const bodyId = useId();
	return (
		<section className="glass-tile col-span-4 rounded-[18px]">
			<button
				type="button"
				aria-expanded={open}
				aria-controls={bodyId}
				onClick={() => onOpenChange(!open)}
				className="flex w-full items-center gap-2.5 rounded-[18px] p-2 text-left outline-none hover:bg-white/4 focus-visible:ring-2 focus-visible:ring-ring"
			>
				<IconWell on={active}>{icon}</IconWell>
				<span className="flex min-w-0 flex-1 flex-col">
					<span className="flex items-center gap-1.5 text-xs font-medium">
						{title}
						{changed && <ChangedDot />}
					</span>
					<span className="truncate text-[11px] text-muted-foreground">{summary}</span>
				</span>
				<CaretDown
					aria-hidden
					className={`mr-1 size-3.5 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none ${open ? "rotate-180" : ""}`}
				/>
			</button>
			{open && (
				<div id={bodyId} className="tile-body border-white/6 border-t px-2 pt-2 pb-2.5">
					{children}
				</div>
			)}
		</section>
	);
}

/** A small rounded choice chip (places, routes); `selected` is the filled state. */
export function Chip({
	selected,
	disabled,
	onClick,
	children,
	label,
}: {
	selected: boolean;
	disabled: boolean;
	onClick: () => void;
	children: ReactNode;
	label?: string;
}) {
	return (
		<button
			type="button"
			aria-pressed={selected}
			aria-label={label}
			disabled={disabled}
			onClick={onClick}
			className={`flex h-7 items-center gap-1.5 rounded-full px-2.5 text-[11px] outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-45 motion-reduce:transition-none [&_svg]:size-3.5 ${
				selected ? "bg-foreground text-background" : "bg-white/8 text-foreground/90 hover:bg-white/12"
			}`}
		>
			{children}
		</button>
	);
}
