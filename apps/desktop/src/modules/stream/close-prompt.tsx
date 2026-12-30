import { Button } from "@delacournz/apogee/button";
import { Power } from "@phosphor-icons/react";
import { useEffect, useRef } from "react";
import { type CloseCopy, closeCopy } from "./close-copy.ts";
import { EndingDevice } from "./stream-state.tsx";

/** Where closing is: the prompt is up, Keep running is closing the window, or Shut down is stopping the device. */
export type Closing = "asking" | "keeping" | "shutting-down";

type ClosePromptProps = {
	copy: CloseCopy;
	busy: boolean;
	onKeep: () => void;
	onShutDown: () => void;
	onCancel: () => void;
};

/**
 * Asked when the window closes on a live device, wherever it runs (this Mac, a runner, warden cloud): keep the
 * device and its lease (the lease TTL then applies and `warden view` reopens it), or shut it down and release the lease. Escape cancels, and focus
 * starts on Keep running so a stray Enter never stops a device. For a device warden won't stop, `copy` says why and
 * offers to release it instead.
 */
export function ClosePrompt({ copy, busy, onKeep, onShutDown, onCancel }: ClosePromptProps) {
	const keepRef = useRef<HTMLButtonElement>(null);

	useEffect(() => {
		keepRef.current?.focus();
		const onKey = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			event.preventDefault();
			onCancel();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [onCancel]);

	return (
		<div
			role="alertdialog"
			aria-modal="true"
			aria-labelledby="close-prompt-title"
			aria-describedby="close-prompt-body"
			className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-background/85 px-6 text-center backdrop-blur-sm"
		>
			<div className="text-muted-foreground">
				<Power size={22} />
			</div>
			<p id="close-prompt-title" className="text-sm font-medium text-foreground">
				Close the viewer?
			</p>
			<p id="close-prompt-body" className="max-w-60 text-xs text-muted-foreground">
				{copy.body}
			</p>
			<div className="mt-2 flex w-full max-w-52 flex-col gap-1.5">
				<Button ref={keepRef} size="sm" variant="outline" disabled={busy} onClick={onKeep}>
					Keep running
				</Button>
				<Button size="sm" variant="destructive" disabled={busy} onClick={onShutDown}>
					{copy.action}
				</Button>
				<Button size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
					Cancel
				</Button>
			</div>
		</div>
	);
}

type CloseOverlayProps = Omit<ClosePromptProps, "busy" | "copy"> & {
	closing: Closing | null;
	/** why warden would leave the device on, or null */
	staysRunning: string | null;
};

/** The close prompt while asking (disabled while Keep running closes), then the shutting-down screen. */
export function CloseOverlay({ closing, staysRunning, ...handlers }: CloseOverlayProps) {
	if (closing === null) return null;
	const copy = closeCopy(staysRunning);
	if (closing === "shutting-down") return <EndingDevice {...copy.busy} />;
	return <ClosePrompt copy={copy} busy={closing === "keeping"} {...handlers} />;
}
