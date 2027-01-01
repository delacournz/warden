import type { DisplayOrientation } from "@delacour/warden-embed/geometry";
import type { InputFrame } from "@delacour/warden-embed/input-frame";
import type { StreamErrorCode, StreamOut } from "@delacour/warden-embed/protocol";
import { type AsyncResult, ok, type Result } from "@delacour/warden-types/result";
import { withDirOf } from "../../exec";
import type {
	FramesPost,
	LiveAskInput,
	LiveDevice,
	LiveEnd,
	LiveError,
	LiveHold,
	LiveOpenInput,
	LiveOpenResult,
} from "../../live-protocol";
import { type DeviceError, type DeviceInput, hasLiveView } from "../../protocol";
import type { Warden } from "../find-warden";
import type { MatchedLease } from "../match";
import { createFinger } from "./finger";
import { createFramePoster } from "./frame-poster";
import type { OpenStream, StreamProcess } from "./stream-process";

/** The page that asks. `signal` aborts when Orca closes it, or gives up on the request. */
export type Asker = { panel: string; signal: AbortSignal };

export type LiveViewsDeps = {
	/** The lease as it is now, only if this workspace still has it. */
	leaseFor: (input: DeviceInput) => AsyncResult<{ lease: MatchedLease }, DeviceError>;
	warden: () => AsyncResult<Warden>;
	/** An env that says nothing about who asks. */
	env: () => Record<string, string | undefined>;
	openStream: OpenStream;
	readShape: (deviceId: string) => Promise<DisplayOrientation | undefined>;
	/** The stream of a click, or of a finished start, came up. */
	onShown: (device: DeviceInput) => void;
	post: (panel: string, post: FramesPost) => void;
	now: () => number;
	setTimer: (run: () => void, ms: number) => unknown;
	clearTimer: (timer: unknown) => void;
};

/** A view that is not over. `since`: when it was asked for. `shown`: its device has answered. */
export type LiveViewing = DeviceInput & { since: number; shown: boolean };

export type LiveViews = {
	open(input: LiveOpenInput, asker: Asker): Promise<LiveOpenResult>;
	hold(viewId: string, asker: Asker): Promise<LiveHold>;
	input(viewId: string, frames: readonly InputFrame[], asker: Asker): void;
	ask(input: LiveAskInput, asker: Asker): void;
	close(viewId: string, asker: Asker): void;
	viewing(): LiveViewing[];
	/** Ends every stream and resolves once their processes are gone. */
	stop(): Promise<void>;
};

/** One `hold` is answered after this long, so a page that is gone is noticed soon. */
const HOLD_MS = 4_000;
/** A view nobody holds for this long is over. */
const LAPSE_MS = 2_000;
/** A phone's first picture can wait for a boot or a cold start of warden's helper. */
const OPEN_MS = 45_000;
const SHAPE_FRESH_MS = 3_000;
/** The phone's turn is animated. */
const TURNED_MS = 900;

type View = {
	id: string;
	panel: string;
	device: LiveViewing;
	/** iPhone simulators only: what to photograph to see which way the app draws. */
	shapeOf: string | undefined;
	stream: StreamProcess;
	finger: ReturnType<typeof createFinger>;
	ended: { promise: Promise<LiveEnd>; resolve: (end: LiveEnd) => void };
	over: boolean;
	lapse: unknown;
	shapeAt: number;
	shapeBusy: boolean;
};

const fail = (code: LiveError["code"], message: string): { success: false; error: LiveError } => ({
	success: false,
	error: { code, message },
});
const UPDATE = fail("update-needed", "This warden cannot show a live view yet.");
const NOT_LEASED = "This workspace no longer leases that device.";

/** What the child was started with that tells warden whose lease it is: the owner's session, or a borrow. */
function identityOf({
	owner,
	matchedBy,
}: MatchedLease): Result<{ args: string[]; env: Record<string, string> }, LiveError> {
	if (!hasLiveView(matchedBy)) return fail("not-leased-here", NOT_LEASED);
	switch (owner.kind) {
		case "session":
			return ok({ args: [], env: { WARDEN_SESSION_ID: owner.sessionId } });
		case "folder":
			return ok({ args: ["--force"], env: {} });
		case "other":
			return fail("not-leased-here", NOT_LEASED);
	}
}

function refusalOf(code: StreamErrorCode, message: string): { success: false; error: LiveError } {
	switch (code) {
		case "NO_LEASE":
		case "LEASE_GONE":
			return fail("not-leased-here", NOT_LEASED);
		case "UNSUPPORTED":
			return fail("unsupported", message);
		default:
			return fail("failed", message);
	}
}

/** warden cannot tell these apart either; its own words blame a viewer first, which a release is not. */
const STOPPED = "Its picture stopped: the device is shutting down, or another viewer took it over.";

function endOf({ reason }: Extract<StreamOut, { t: "end" }>): LiveEnd {
	switch (reason) {
		case "superseded":
			return { kind: "superseded" };
		case "lease-released":
			return { kind: "lease-over", reason: "released" };
		case "lease-expired":
			return { kind: "lease-over", reason: "expired" };
		case "source-failed":
			return { kind: "failed", message: STOPPED };
		case "closed":
			return { kind: "closed" };
	}
}

/**
 * The live views of every panel: one `warden stream` each, for as long as its page holds it. Which lease, session and
 * flags warden sees comes from a fresh match of the workspace here, never from the page.
 */
export function createLiveViews(deps: LiveViewsDeps): LiveViews {
	const views = new Map<string, View>();
	const closing = new Set<Promise<void>>();
	/** Per page, the view it asked for last: one closed or replaced while its lease is looked up never starts. */
	const wanted = new Map<string, string>();
	let stopped = false;

	const poster = createFramePoster({
		post: (post) => {
			const view = views.get(post.viewId);
			if (view) deps.post(view.panel, post);
		},
		needKey: (viewId) => views.get(viewId)?.stream.write({ t: "keyframe" }),
		now: deps.now,
		setTimer: deps.setTimer,
	});

	/** Nothing more comes from the device. The page still gets to read why, unless it is gone too. */
	function end(view: View, why: LiveEnd): void {
		if (view.over) return;
		view.over = true;
		view.finger.stop();
		poster.drop(view.id);
		const closed = view.stream.close().finally(() => closing.delete(closed));
		closing.add(closed);
		view.ended.resolve(why);
	}
	function forget(view: View): void {
		deps.clearTimer(view.lapse);
		end(view, { kind: "closed" });
		if (views.get(view.id) === view) views.delete(view.id);
	}
	function awaitHold(view: View): void {
		deps.clearTimer(view.lapse);
		view.lapse = deps.setTimer(() => forget(view), LAPSE_MS);
	}
	const viewOf = (viewId: string, { panel }: Asker): View | undefined => {
		const view = views.get(viewId);
		return view?.panel === panel ? view : undefined;
	};

	async function lookAtShape(view: View): Promise<void> {
		if (!view.shapeOf || view.shapeBusy || view.over) return;
		view.shapeBusy = true;
		view.shapeAt = deps.now();
		const drawn = await deps.readShape(view.shapeOf).catch(() => undefined);
		view.shapeBusy = false;
		if (drawn && !view.over) poster.remark(view.id, { drawn });
	}

	type Start = {
		device: LiveViewing;
		lease: MatchedLease;
		argv: readonly string[];
		env: Record<string, string | undefined>;
	};

	/** The stream this page may have, looked up now. */
	async function startFor({ workspaceId, leaseId }: LiveOpenInput): AsyncResult<Start, LiveError> {
		const since = deps.now();
		const warden = await deps.warden();
		if (!warden.success) return fail("failed", "warden was not found.");
		// Read last: what warden is told about the lease must be true when it starts.
		const found = await deps.leaseFor({ workspaceId, leaseId });
		if (!found.success) {
			const { code, message } = found.error;
			return fail(code === "not-leased-here" ? code : "failed", message);
		}
		const { lease } = found.data;
		if (lease.host !== undefined) return fail("unsupported", "Only devices on this Mac have a live view.");
		const identity = identityOf(lease);
		if (!identity.success) return identity;
		const { argv } = warden.data;
		return ok({
			device: { workspaceId, leaseId: lease.leaseId, since, shown: false },
			lease,
			argv: [...argv, "stream", lease.leaseId, ...identity.data.args],
			env: { ...withDirOf(deps.env(), argv[0]), ...identity.data.env },
		});
	}

	/** Starts the stream; `answer` gets what it says first: its device, or why there is none. */
	function start(
		id: string,
		panel: string,
		{ device, lease, argv, env }: Start,
		answer: (result: LiveOpenResult) => void
	): View {
		const stream = deps.openStream(argv, env, { message: (message) => heard(message), exit: (text) => exited(text) });
		const view: View = {
			id,
			panel,
			device,
			shapeOf: lease.platform === "ios" && !lease.physical ? lease.deviceId : undefined,
			stream,
			finger: createFinger({
				send: (frame) => stream.write({ t: "input", frame }),
				sleep: (ms) => new Promise((resolve) => void deps.setTimer(resolve, ms)),
			}),
			ended: Promise.withResolvers<LiveEnd>(),
			over: false,
			lapse: undefined,
			shapeAt: Number.NEGATIVE_INFINITY,
			shapeBusy: false,
		};
		views.set(id, view);

		function heard(message: StreamOut): void {
			if (view.over) return;
			switch (message.t) {
				case "hello": {
					const { name, platform, width, height } = message;
					const said: LiveDevice = { name, platform, screen: { width, height } };
					answer(ok(said));
					break;
				}
				case "au": {
					const { t: _, ...unit } = message;
					poster.unit(id, unit);
					break;
				}
				case "input-error":
					poster.remark(id, { refused: message.message });
					break;
				case "error":
					answer(refusalOf(message.code, message.message));
					break;
				case "end":
					end(view, endOf(message));
			}
		}
		function exited(stderr: string): void {
			// Only an answer if there was none: a warden too old for the command or its flag says so and leaves.
			const message = stderr || "warden stopped without a word.";
			answer(/unknown (command|option)/.test(stderr) ? UPDATE : fail("failed", message));
			end(view, { kind: "failed", message });
		}
		return view;
	}

	async function open(input: LiveOpenInput, asker: Asker): Promise<LiveOpenResult> {
		const old = [...views.values()].filter(({ id, panel }) => panel === asker.panel || id === input.viewId);
		for (const view of old) forget(view);
		wanted.set(asker.panel, input.viewId);
		const found = await startFor(input);
		const still = wanted.get(asker.panel) === input.viewId;
		if (still) wanted.delete(asker.panel);
		if (!found.success) return found;
		if (!still || asker.signal.aborted || stopped) return fail("failed", "The view was closed.");

		const { promise, resolve } = Promise.withResolvers<LiveOpenResult>();
		const view = start(input.viewId, asker.panel, found.data, resolve);
		const gone = () => {
			resolve(fail("failed", "The panel was closed."));
			forget(view);
		};
		asker.signal.addEventListener("abort", gone, { once: true });
		const patience = deps.setTimer(() => resolve(fail("failed", "The device sent no picture.")), OPEN_MS);
		const answer = await promise;
		deps.clearTimer(patience);
		asker.signal.removeEventListener("abort", gone);
		if (!answer.success) forget(view);
		else {
			view.device.shown = true;
			const { workspaceId, leaseId } = view.device;
			deps.onShown({ workspaceId, leaseId });
			awaitHold(view);
			void lookAtShape(view);
		}
		return answer;
	}

	async function hold(viewId: string, asker: Asker): Promise<LiveHold> {
		const view = viewOf(viewId, asker);
		if (!view) return { kind: "closed" };
		deps.clearTimer(view.lapse);
		const gone = () => forget(view);
		asker.signal.addEventListener("abort", gone, { once: true });
		let wait: unknown;
		const still = new Promise<LiveHold>((resolve) => {
			wait = deps.setTimer(() => resolve({ kind: "live" }), HOLD_MS);
		});
		const answer = await Promise.race([view.ended.promise, still]);
		deps.clearTimer(wait);
		asker.signal.removeEventListener("abort", gone);
		if (answer.kind !== "live") forget(view);
		else if (!view.over) awaitHold(view);
		return answer;
	}

	return {
		open,
		hold,
		input(viewId, frames, asker) {
			const view = viewOf(viewId, asker);
			if (!view || view.over) return;
			view.finger.push(frames);
			if (frames.some(({ type }) => type === "orientation")) {
				deps.setTimer(() => void lookAtShape(view), TURNED_MS);
			} else if (
				deps.now() - view.shapeAt > SHAPE_FRESH_MS &&
				frames.some((frame) => frame.type === "touch" && frame.phase === "down")
			) {
				void lookAtShape(view);
			}
		},
		ask({ viewId, what }, asker) {
			const view = viewOf(viewId, asker);
			if (!view || view.over) return;
			if (what === "keyframe") view.stream.write({ t: "keyframe" });
			else if (deps.now() - view.shapeAt > SHAPE_FRESH_MS) void lookAtShape(view);
		},
		close(viewId, asker) {
			if (wanted.get(asker.panel) === viewId) wanted.delete(asker.panel);
			const view = viewOf(viewId, asker);
			if (view) forget(view);
		},
		viewing: () => [...views.values()].flatMap(({ over, device }) => (over ? [] : [{ ...device }])),
		async stop() {
			stopped = true;
			for (const view of [...views.values()]) forget(view);
			await Promise.all(closing);
		},
	};
}
