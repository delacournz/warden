import type { Result } from "@delacour/warden-types/result";
import type {
	FrameCarrier,
	FramePictures,
	FramesReply,
	InputReply,
	ListReply,
	OpenReason,
	OpenReply,
	ViewChoice,
	ViewError,
	ViewStart,
} from "../device-view";
import type { DisplayOrientation } from "../geometry";
import type { InputFrame, Platform } from "../input-frame";
import { createInputQueue } from "../input-queue";

type Answer<T> = Promise<Result<T, ViewError>>;

/** The view's calls to its server. One that rejects never reached it, or the host gave up waiting. */
export type ViewTransport = {
	list(args: { token: string }): Answer<ListReply>;
	open(args: { token: string; viewer: string; reason: OpenReason; stills: boolean }): Answer<OpenReply>;
	frames(args: {
		token: string;
		sessionId: string;
		since: number;
		carrier: FrameCarrier;
		stills: boolean;
		needKey: boolean;
		turned: boolean;
	}): Answer<FramesReply>;
	input(args: { token: string; sessionId: string; frames: InputFrame[] }): Answer<InputReply>;
	close(args: { token: string; sessionId: string }): Answer<void>;
};

export type ViewState =
	| { kind: "connecting"; name?: string }
	| { kind: "choosing"; devices: ViewChoice[] }
	| { kind: "no_device" }
	| { kind: "live"; name: string; platform: Platform; screen: { width: number; height: number }; stills: boolean }
	/** out of sight: nothing is asked for, so the lease is not kept alive either */
	| { kind: "paused"; name: string }
	| { kind: "superseded"; name: string }
	| { kind: "ended"; name: string; reason?: "released" | "expired" }
	/** the server does not know this view any more */
	| { kind: "expired" }
	| { kind: "failed"; message: string; retry: boolean };

/** `fresh`: the first picture of a new stream, so a player starts over. */
export type Picture = FramePictures & { fresh: boolean };

export type DeviceViewOptions = {
	transport: ViewTransport;
	/** a random name for this drawing of the view */
	viewer: string;
	/** whether it can decode video; without it the view gets stills */
	video: boolean;
	show: (picture: Picture) => void;
	onState: (state: ViewState) => void;
	/** whether the page shows the phone turned: the server then looks more often which way the app in front draws itself */
	turned?: () => boolean;
	onDrawn?: (drawn: DisplayOrientation) => void;
	/** the device did not take an input */
	onRefused?: (message: string) => void;
	times?: { hideAfterMs?: number; retryMs?: number; stillsEveryMs?: number };
};

export type DeviceView = {
	/** what `device_view` answered */
	start(start: ViewStart): void;
	/** `device_view` refused */
	refuse(message: string): void;
	setVisible(visible: boolean): void;
	/** the state's one button: show here, try again, or look again */
	act(): void;
	choose(index: number): void;
	send(frame: InputFrame): void;
	/** the player lost its place */
	needKeyframe(): void;
	dispose(): Promise<void>;
};

type Target = { token: string; name: string };
type Stream = { token: string; sessionId: string };

/** calls in a row that may fail before the view gives up */
const MAX_MISSES = 5;
/** streams in a row that may end without a picture */
const MAX_BARREN = 2;
const NO_ANSWER: ViewState = { kind: "failed", message: "The app stopped answering this view.", retry: true };
const NO_PICTURES: ViewState = {
	kind: "failed",
	message: "This app does not pass pictures on to the view.",
	retry: false,
};
const NO_STREAM: ViewState = {
	kind: "failed",
	message: "The device's stream keeps ending before a picture.",
	retry: true,
};

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * A device view without its page: which call comes next, and what the user is told. A stream that was superseded,
 * ended or failed stays so until the user asks for it; one that was only lost (the server was replaced, or the view
 * was out of sight too long) comes back by itself, unless someone else has the device by then.
 */
export function createDeviceView(options: DeviceViewOptions): DeviceView {
	const { transport, viewer, video, show, onState } = options;
	const { hideAfterMs = 2_000, retryMs = 500, stillsEveryMs = 500 } = options.times ?? {};
	const stills = !video;

	let started: ViewStart | undefined;
	let target: Target | undefined;
	let stream: Stream | undefined;
	let state: ViewState | undefined;
	/** each start of the device ends the one before */
	let run = 0;
	let disposed = false;
	let carrier: FrameCarrier = "meta";
	let wantsKey = false;

	let hidden = true;
	let hideTimer: ReturnType<typeof setTimeout> | undefined;
	let onShown: (() => void)[] = [];

	const set = (next: ViewState) => {
		if (disposed || (state?.kind === next.kind && next.kind !== "failed")) return;
		state = next;
		onState(next);
	};
	const isLive = () => state?.kind === "live";

	const queue = createInputQueue(async (frames) => {
		if (stream === undefined) return;
		const { token, sessionId } = stream;
		const reply = await transport.input({ token, sessionId, frames });
		const refusal = reply.success ? reply.data.refused[0]?.message : undefined;
		if (refusal !== undefined) options.onRefused?.(refusal);
	});

	const shownAgain = (): Promise<void> =>
		hidden ? new Promise((resolve) => onShown.push(resolve)) : Promise.resolve();

	const closeStream = async (): Promise<void> => {
		const open = stream;
		stream = undefined;
		queue.clear();
		if (open !== undefined) await transport.close(open).catch(() => undefined);
	};

	const refusal = (error: ViewError, name: string): ViewState => {
		if (error.code === "VIEW_EXPIRED") return { kind: "expired" };
		if (error.code === "LEASE_GONE") return { kind: "ended", name };
		return { kind: "failed", message: error.message, retry: true };
	};

	/** A call's reply, or nothing once too many in a row never came. */
	const answered = async <T>(call: () => Answer<T>, mine: () => boolean): Promise<Result<T, ViewError> | undefined> => {
		for (let misses = 0; mine(); await pause(retryMs)) {
			try {
				return await call();
			} catch {
				if (++misses >= MAX_MISSES) return undefined;
			}
		}
		return undefined;
	};

	/** What one poll means: pictures to go on from, a state the view stays in, or a stream that is gone. */
	type Step =
		| { kind: "on"; pictures?: FramePictures; drawn?: DisplayOrientation }
		| { kind: "over"; state: ViewState }
		| { kind: "lost" };

	const stepOf = (reply: Result<FramesReply, ViewError> | undefined, name: string): Step => {
		if (reply === undefined) return { kind: "over", state: NO_ANSWER };
		if (!reply.success) {
			const gone = reply.error.code === "NO_SESSION";
			return gone ? { kind: "lost" } : { kind: "over", state: refusal(reply.error, name) };
		}
		const batch = reply.data;
		switch (batch.state) {
			case "superseded":
				return { kind: "over", state: { kind: "superseded", name } };
			case "lease_gone":
				return { kind: "over", state: { kind: "ended", name, reason: batch.reason } };
			case "failed":
				return { kind: "over", state: { kind: "failed", message: batch.message, retry: true } };
			case "live":
				return { ...picturesOf(batch), ...(batch.drawn === undefined ? {} : { drawn: batch.drawn }) };
		}
	};

	/** A host that drops a result's `_meta` is asked for the pictures the other way from then on. */
	const picturesOf = ({ pictures, count }: Extract<FramesReply, { state: "live" }>): Step => {
		if (pictures !== undefined) return { kind: "on", pictures };
		if (count > 0 && carrier === "structured") return { kind: "over", state: NO_PICTURES };
		if (count > 0) carrier = "structured";
		return { kind: "on" };
	};

	/** Shows one stream until it is over, and the state is set, or it is lost. */
	const pump = async (
		open: Extract<OpenReply, { state: "open" }>,
		token: string,
		mine: () => boolean
	): Promise<{ lost: boolean; pictures: boolean }> => {
		const { sessionId, name, platform, screen } = open;
		let since = 0;
		let pictures = false;
		const poll = () => {
			const needKey = wantsKey;
			wantsKey = false;
			return transport.frames({
				token,
				sessionId,
				since,
				carrier,
				stills,
				needKey,
				turned: options.turned?.() ?? false,
			});
		};
		const draw = (next: FramePictures) => {
			show({ ...next, fresh: !pictures });
			pictures = true;
			if (next.kind === "units") since = next.units.at(-1)?.seq ?? since;
		};
		const sleep = () => {
			if (pictures) set({ kind: "paused", name });
			return shownAgain();
		};
		/** One poll: whether the stream goes on. */
		const turn = async (): Promise<Step["kind"]> => {
			const reply = await answered(poll, mine);
			if (!mine()) return "over";
			const step = stepOf(reply, name);
			if (step.kind === "over") set(step.state);
			if (step.kind !== "on") return step.kind;
			if (step.drawn !== undefined) options.onDrawn?.(step.drawn);
			if (step.pictures !== undefined) draw(step.pictures);
			if (pictures && !hidden) set({ kind: "live", name, platform, screen, stills });
			if (stills) await pause(stillsEveryMs);
			return "on";
		};
		let last: Step["kind"] = "on";
		while (last === "on" && mine()) {
			if (hidden) await sleep();
			else last = await turn();
		}
		return { lost: last === "lost", pictures };
	};

	/** The device's stream, or the state that says why there is none; undefined when the view moved on meanwhile. */
	const connect = async (
		{ token, name }: Target,
		reason: OpenReason,
		mine: () => boolean
	): Promise<Extract<OpenReply, { state: "open" }> | ViewState | undefined> => {
		set({ kind: "connecting", name });
		const opened = await transport.open({ token, viewer, reason, stills }).catch(() => undefined);
		if (!mine()) {
			if (opened?.success && opened.data.state === "open")
				void transport.close({ token, sessionId: opened.data.sessionId }).catch(() => undefined);
			return undefined;
		}
		if (opened === undefined) return NO_ANSWER;
		if (!opened.success) return refusal(opened.error, name);
		return opened.data.state === "open" ? opened.data : { kind: "superseded", name };
	};

	/** Opens and shows the device once: `over` = the state is set or the view moved on, else whether it ever showed. */
	const showOnce = async (
		to: Target,
		reason: OpenReason,
		mine: () => boolean
	): Promise<"over" | "shown" | "barren"> => {
		await shownAgain();
		if (!mine()) return "over";
		const opened = await connect(to, reason, mine);
		if (opened === undefined) return "over";
		if ("kind" in opened) {
			set(opened);
			return "over";
		}
		const on: Stream = { token: to.token, sessionId: opened.sessionId };
		stream = on;
		const { lost, pictures } = await pump(opened, to.token, mine);
		if (stream === on) stream = undefined;
		if (!lost) return "over";
		return pictures ? "shown" : "barren";
	};

	const play = async (to: Target, first: OpenReason): Promise<void> => {
		const id = ++run;
		const mine = () => !disposed && id === run;
		target = to;
		await closeStream();
		let barren = 0;
		for (let reason = first; mine(); reason = "resume") {
			const went = await showOnce(to, reason, mine);
			if (went === "over") return;
			barren = went === "shown" ? 0 : barren + 1;
			if (barren >= MAX_BARREN) return set(NO_STREAM);
			await pause(retryMs);
		}
	};

	/** `again`: the user pressed the button, so the one device that turned up is what they want. */
	const look = async (token: string, again: boolean): Promise<void> => {
		const id = ++run;
		await shownAgain();
		if (disposed || id !== run) return;
		set({ kind: "connecting" });
		const listed = await transport.list({ token }).catch(() => undefined);
		if (disposed || id !== run) return;
		if (listed === undefined) return set(NO_ANSWER);
		if (!listed.success) return set(refusal(listed.error, ""));
		const { devices } = listed.data;
		const [only] = devices;
		if (only === undefined) return set({ kind: "no_device" });
		if (again && devices.length === 1) return play(only, "take");
		set({ kind: "choosing", devices });
	};

	return {
		start(start) {
			if (disposed || started?.token === start.token) return;
			started = start;
			target = undefined;
			void (start.kind === "device" ? play(start, "mount") : look(start.token, false));
		},
		refuse(message) {
			if (started === undefined) set({ kind: "failed", message, retry: false });
		},
		setVisible(visible) {
			if (disposed) return;
			clearTimeout(hideTimer);
			if (!visible) {
				hideTimer = setTimeout(() => {
					hidden = true;
				}, hideAfterMs);
				return;
			}
			hidden = false;
			const waiting = onShown;
			onShown = [];
			for (const go of waiting) go();
		},
		act() {
			if (disposed || started === undefined) return;
			const again = state?.kind === "superseded" || (state?.kind === "failed" && state.retry);
			if (again && target !== undefined) void play(target, "take");
			else if (again || state?.kind === "no_device") void look(started.token, true);
		},
		choose(index) {
			if (disposed || state?.kind !== "choosing") return;
			const device = state.devices[index];
			if (device !== undefined) void play(device, "take");
		},
		send(frame) {
			if (!disposed && isLive()) queue.push(frame);
		},
		needKeyframe() {
			wantsKey = true;
		},
		async dispose() {
			if (disposed) return;
			disposed = true;
			clearTimeout(hideTimer);
			await closeStream();
		},
	};
}
