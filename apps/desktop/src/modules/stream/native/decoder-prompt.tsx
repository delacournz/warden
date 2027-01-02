import { Button } from "@delacournz/apogee/button";
import { FilmSlate } from "@phosphor-icons/react";
import type { MissingDecoder } from "./decoder-check.ts";

type DecoderPromptProps = { state: MissingDecoder; onInstall: () => void; onCheck: () => void };

/**
 * Shown over the screen on a Linux with no H.264 decoder: install the distribution's own (the system asks for the
 * password), or run the command shown in a terminal and check again. The app ships no decoder itself.
 */
export function DecoderPrompt({ state, onInstall, onCheck }: DecoderPromptProps) {
	const { command, automatic, busy, problem } = state;
	return (
		<div
			role="alertdialog"
			aria-labelledby="decoder-prompt-title"
			aria-describedby="decoder-prompt-body"
			className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-background px-6 text-center"
		>
			<div className="text-muted-foreground">
				<FilmSlate size={22} />
			</div>
			<p id="decoder-prompt-title" className="text-sm font-medium text-foreground">
				Install a video decoder
			</p>
			<p id="decoder-prompt-body" className="max-w-60 text-xs text-muted-foreground">
				{command
					? "Live video needs an H.264 decoder, and this system has none that works. Your distribution has one:"
					: "Live video needs an H.264 decoder for GStreamer, and this system has none that works. Install one with your package manager, then check again."}
			</p>
			{command && (
				<code className="max-w-full select-all break-words rounded-md border bg-muted px-2 py-1.5 font-mono text-[11px] text-foreground">
					{command}
				</code>
			)}
			{problem && (
				<p role="alert" className="max-w-60 break-words text-xs text-destructive">
					{problem}
				</p>
			)}
			<div className="mt-2 flex w-full max-w-52 flex-col gap-1.5">
				{automatic && (
					<Button size="sm" disabled={busy !== null} onClick={onInstall}>
						{busy === "installing" ? "Installing…" : "Install"}
					</Button>
				)}
				<Button size="sm" variant="outline" disabled={busy !== null} onClick={onCheck}>
					{busy === "checking" ? "Checking…" : "Check again"}
				</Button>
			</div>
		</div>
	);
}
