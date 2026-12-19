import { Check, Copy } from "lucide-react";
import { type MouseEvent, type ReactElement, useState } from "react";
import { placementOfTarget, track } from "@/lib/analytics/track";

/**
 * A shell command on one line with a copy button; the command is the label, so it is never truncated away.
 * A copy is tracked with the command, the package manager tab it came from and where on the page it sits.
 */
export function CopyCommand({ command, manager }: { command: string; manager: string }): ReactElement {
	const [copied, setCopied] = useState(false);

	const copy = async (event: MouseEvent<HTMLButtonElement>) => {
		const placement = placementOfTarget(event.currentTarget);
		try {
			await navigator.clipboard.writeText(command);
			setCopied(true);
			track({ name: "copy", what: "command", command, manager, placement });
			window.setTimeout(() => setCopied(false), 1600);
		} catch {
			setCopied(false);
		}
	};

	return (
		<div className="flex min-w-0 items-center gap-2 rounded-[var(--radius-group)] border border-hairline bg-surface py-1.5 ps-4 pe-1.5">
			<code className="min-w-0 flex-1 whitespace-pre-wrap font-mono text-[12.5px] [overflow-wrap:anywhere] text-ink sm:overflow-x-auto sm:whitespace-nowrap">
				<span className="select-none text-ink-2">$ </span>
				{command}
			</code>
			<button
				aria-label={copied ? "Copied" : `Copy ${command}`}
				className="flex size-8 shrink-0 items-center justify-center rounded-full text-ink-2 transition-colors hover:bg-fill hover:text-ink"
				onClick={copy}
				type="button"
			>
				{copied ? <Check className="size-4" /> : <Copy className="size-4" />}
			</button>
		</div>
	);
}
