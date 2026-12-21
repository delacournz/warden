import { Button } from "@delacournz/apogee/button";
import { Input } from "@delacournz/apogee/input";
import { Popover, PopoverContent, PopoverTrigger } from "@delacournz/apogee/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@delacournz/apogee/tooltip";
import { Link } from "@phosphor-icons/react";
import { type FormEvent, useContext, useState } from "react";
import { HintSideContext, IconButton } from "./icon-button.tsx";
import { iconButtonClass } from "./icon-class.ts";
import { normalizeUrl } from "./url.ts";

type OpenUrlActionProps = {
	onOpenUrl: (url: string) => void;
	disabledReason: string | null;
};

/**
 * The open-URL button and its popover, round like the rest of the dock. Disabled, it is a plain disabled
 * icon button with the reason.
 */
export function OpenUrlAction({ onOpenUrl, disabledReason }: OpenUrlActionProps) {
	const [url, setUrl] = useState("");
	const [open, setOpen] = useState(false);
	const side = useContext(HintSideContext);
	const target = normalizeUrl(url);

	if (disabledReason) {
		return (
			<IconButton label="Open URL on device" onClick={() => undefined} disabledReason={disabledReason} round>
				<Link />
			</IconButton>
		);
	}

	const submit = (event: FormEvent) => {
		event.preventDefault();
		if (!target) return;
		onOpenUrl(target);
		setUrl("");
		setOpen(false);
	};

	return (
		<Popover open={open} onOpenChange={setOpen}>
			<Tooltip>
				<TooltipTrigger
					render={
						<PopoverTrigger
							render={
								<Button
									variant="ghost"
									size="icon-xs"
									aria-label="Open URL on device"
									className={iconButtonClass({ round: true })}
								/>
							}
						/>
					}
				>
					<Link />
				</TooltipTrigger>
				<TooltipContent side={side}>Open URL on device</TooltipContent>
			</Tooltip>
			<PopoverContent side={side} align="start" sideOffset={8}>
				<form className="flex w-[min(18rem,calc(100vw-3rem))] flex-col gap-2" onSubmit={submit}>
					<label htmlFor="open-url" className="text-xs font-medium">
						Open a URL on the device
					</label>
					<div className="flex gap-2">
						<Input
							id="open-url"
							name="url"
							type="text"
							inputMode="url"
							aria-label="URL to open on the device"
							className="min-w-0 flex-1"
							size="sm"
							placeholder="example.com or app://path"
							value={url}
							onChange={(e) => setUrl(e.target.value)}
							autoComplete="off"
							autoCorrect="off"
							spellCheck={false}
							autoFocus
						/>
						<Button type="submit" size="sm" disabled={!target}>
							Open
						</Button>
					</div>
				</form>
			</PopoverContent>
		</Popover>
	);
}
