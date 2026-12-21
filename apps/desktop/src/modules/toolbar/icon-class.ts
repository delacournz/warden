/** Muted until hovered or focused; disabled, it drops its well and fades. Toggles shape themselves with it. */
export const QUIET =
	"text-muted-foreground hover:text-foreground focus-visible:text-foreground disabled:border-transparent! disabled:bg-transparent! disabled:opacity-40 disabled:shadow-none! disabled:before:hidden";

/** In a dock capsule: round (its focus ring too), a soft hover well, and room for a corner badge. */
export const ROUND = "relative rounded-full! before:rounded-full! hover:bg-white/8";

const DESTRUCTIVE = "hover:bg-destructive/15 hover:text-destructive";

type IconButtonLook = {
	destructive?: boolean;
	round?: boolean;
};

/**
 * Classes for a ghost icon button. Every icon button in the titlebar and dock takes them from here,
 * popover triggers included, so a dock button cannot fall back to the library's square corner.
 */
export function iconButtonClass({ destructive = false, round = false }: IconButtonLook): string {
	return [QUIET, destructive ? DESTRUCTIVE : "", round ? ROUND : ""].filter(Boolean).join(" ");
}
