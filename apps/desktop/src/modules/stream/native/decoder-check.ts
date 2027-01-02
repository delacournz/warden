import { type DecoderState, decoderState, installDecoder } from "./native-view.api.ts";

export type MissingDecoder = {
	t: "missing";
	command: string | null;
	automatic: boolean;
	busy: "installing" | "checking" | null;
	/** why the last try did not help */
	problem: string | null;
};
export type DecoderView = { t: "ready" } | MissingDecoder;

export type DecoderApi = { state: (retry: boolean) => Promise<DecoderState>; install: () => Promise<void> };

const API: DecoderApi = { state: decoderState, install: installDecoder };

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Whether this Linux can decode the video, and the ways out when it cannot. `look` only looks; `install` and `check`
 * also start the picture again once there is a decoder.
 */
export function createDecoderCheck(onView: (view: DecoderView) => void, api: DecoderApi = API) {
	let view: DecoderView = { t: "ready" };
	const show = (next: DecoderView) => {
		view = next;
		onView(next);
	};
	const ask = async (retry: boolean, problem: string | null) => {
		const { ready, command, automatic } = await api.state(retry);
		show(ready ? { t: "ready" } : { t: "missing", command, automatic, busy: null, problem });
	};
	const attempt = async (
		busy: "installing" | "checking",
		failed: (why: string) => string,
		work: () => Promise<void>
	) => {
		if (view.t !== "missing" || view.busy !== null) return;
		const before = view;
		show({ ...before, busy, problem: null });
		try {
			await work();
			await ask(true, "Still no H.264 decoder found.");
		} catch (e) {
			show({ ...before, busy: null, problem: failed(message(e)) });
		}
	};
	return {
		look: () => ask(false, null),
		install: () => attempt("installing", (why) => `Not installed: ${why}. Try the command in a terminal.`, api.install),
		check: () =>
			attempt(
				"checking",
				(why) => `Could not check: ${why}`,
				async () => undefined
			),
	};
}
