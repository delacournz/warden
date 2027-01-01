import type { CommandContext } from "./context";
import type { Spinner } from "./ui";

/** A spinner inside a running one: its lines are printed above it, so only one ever draws on the terminal. */
function nested(outer: Spinner, text: string): Spinner {
	outer.log(text);
	const say = (line?: string) => outer.log(line ?? text);
	return { update: say, log: (line) => outer.log(line), succeed: say, fail: say, stop: () => {} };
}

/**
 * Run `work` under a spinner; anything the work writes to `ctx.err` (progress notes such as
 * "golden: building …") is printed above the spinner instead of garbling it, and so is a spinner of its own.
 */
export async function withSpinner<T>(
	ctx: CommandContext,
	text: string,
	work: (ctx: CommandContext, spinner: Spinner) => Promise<T>
): Promise<T> {
	const spinner = ctx.ui.spinner(text);
	const inside: CommandContext = {
		...ctx,
		err: (line) => spinner.log(line),
		ui: { ...ctx.ui, spinner: (inner) => nested(spinner, inner) },
	};
	try {
		return await work(inside, spinner);
	} finally {
		spinner.stop();
	}
}
