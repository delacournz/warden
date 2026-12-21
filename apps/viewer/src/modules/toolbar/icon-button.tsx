import { Button } from "@delacournz/apogee/button";
import { Toggle } from "@delacournz/apogee/toggle";
import { Tooltip, TooltipContent, TooltipTrigger } from "@delacournz/apogee/tooltip";
import { cloneElement, createContext, type ReactElement, type ReactNode, useContext } from "react";

export type HintSide = "top" | "bottom";

/** Which side of a control its tooltip opens on: below in the titlebar, above in the bottom bar. */
export const HintSideContext = createContext<HintSide>("bottom");

const QUIET =
	"text-muted-foreground hover:text-foreground focus-visible:text-foreground disabled:border-transparent! disabled:bg-transparent! disabled:opacity-40 disabled:shadow-none! disabled:before:hidden";

/** In a dock capsule: round, a soft hover well, and room for a corner badge. */
const ROUND = "relative rounded-full! before:rounded-full! hover:bg-white/8";

type HintProps = {
	label: string;
	disabledReason: string | null;
	control: ReactElement;
	children: ReactNode;
};

/**
 * Tooltip around an icon control. A disabled control receives no pointer events, so its tooltip hangs
 * off a focusable wrapper and explains why; an enabled one shows its label.
 */
function Hint({ label, disabledReason, control, children }: HintProps) {
	const side = useContext(HintSideContext);
	if (disabledReason) {
		return (
			<Tooltip>
				<TooltipTrigger render={<span className="inline-flex" />}>{cloneElement(control, {}, children)}</TooltipTrigger>
				<TooltipContent side={side}>{disabledReason}</TooltipContent>
			</Tooltip>
		);
	}
	return (
		<Tooltip>
			<TooltipTrigger render={control}>{children}</TooltipTrigger>
			<TooltipContent side={side}>{label}</TooltipContent>
		</Tooltip>
	);
}

type IconButtonProps = {
	label: string;
	onClick: () => void;
	children: ReactNode;
	destructive?: boolean;
	disabledReason?: string | null;
	round?: boolean;
	className?: string;
};

/** A small ghost icon button with an accessible name and a tooltip; `disabledReason` disables it. */
export function IconButton({
	label,
	onClick,
	children,
	destructive = false,
	disabledReason = null,
	round = false,
	className = "",
}: IconButtonProps) {
	const tone = destructive ? `${QUIET} hover:bg-destructive/15 hover:text-destructive` : QUIET;
	const style = `${tone} ${round ? ROUND : ""} ${className}`;
	const control = (
		<Button
			variant="ghost"
			size="icon-xs"
			aria-label={label}
			onClick={onClick}
			disabled={disabledReason !== null}
			className={style}
		/>
	);
	return (
		<Hint label={label} disabledReason={disabledReason} control={control}>
			{children}
		</Hint>
	);
}

type IconToggleProps = {
	label: string;
	pressed: boolean;
	onPressedChange: (pressed: boolean) => void;
	children: ReactNode;
	disabledReason?: string | null;
	round?: boolean;
};

/** An icon toggle with an accessible name and a tooltip; the pressed state is the accent. */
export function IconToggle({
	label,
	pressed,
	onPressedChange,
	children,
	disabledReason = null,
	round = false,
}: IconToggleProps) {
	const shape = round
		? `size-7 ${ROUND} data-pressed:bg-white/12 data-pressed:text-foreground`
		: "size-6 data-pressed:text-primary";
	const control = (
		<Toggle
			size="sm"
			aria-label={label}
			pressed={pressed}
			onPressedChange={onPressedChange}
			disabled={disabledReason !== null}
			className={`min-h-0 min-w-0 p-0 ${QUIET} ${shape}`}
		/>
	);
	return (
		<Hint label={label} disabledReason={disabledReason} control={control}>
			{children}
		</Hint>
	);
}
