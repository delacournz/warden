import type { DisplayOrientation } from "@delacour/warden-embed/geometry";
import type { InputFrame } from "@delacour/warden-embed/input-frame";
import type { AccessUnit } from "@delacour/warden-embed/protocol";
import {
	type FramesPost,
	LIVE,
	type LiveAskInput,
	type LiveDevice,
	type LiveEnd,
	type LiveHold,
	type LiveOpenResult,
} from "../../live-protocol";
import type { JsonValue } from "../../orca-api";
import type { DeviceInput } from "../../protocol";
import { createSender, retryAfter, type Sender } from "./sender";
import { createUnitJoiner } from "./units";

/** What the user chose to see. */
export type LiveTarget = DeviceInput & { name: string };

export type LiveState =
	| { kind: "off" }
	| { kind: "connecting"; target: LiveTarget }
	| { kind: "live"; target: LiveTarget; device: LiveDevice }
	/** The page was out of sight, so the stream was let go. */
	| { kind: "paused"; target: LiveTarget }
	| { kind: "superseded"; target: LiveTarget }
	| { kind: "ended"; target: LiveTarget; reason: "released" | "expired" | "not-leased" }
	| { kind: "update-needed"; target: LiveTarget }
	| { kind: "failed"; target: LiveTarget; message: string; retry: boolean };

export type LiveController = {
	start(target: LiveTarget): void;
	/** The same device again, only ever because the user pressed a button. */
	again(): void;
	/** Back to the list. */
	stop(): void;
	/** The page may have gone out of sight: lets the stream go at once if it did. */
	look(): void;
	/** The leases this workspace has now, as the list reads them. */
	leased(leaseIds: readonly string[]): void;
	/** The stream broke, which may turn out to be the end of its lease. */
	broken(): boolean;
	frames(post: FramesPost): void;
	send(frame: InputFrame): void;
	ask(what: LiveAskInput["what"]): void;
};

export type LiveDeps = {
	request: (name: string, input: JsonValue, timeoutMs: number) => Promise<unknown>;
	/** Whether the page is on screen right now. */
	visible: () => boolean;
	sleep: (ms: number) => Promise<void>;
	newId: () => string;
	onState: (state: LiveState) => void;
	/** `fresh`: the first units of a new stream. */
	onUnits: (units: AccessUnit[], fresh: boolean) => void;
	onDrawn: (drawn: DisplayOrientation) => void;
	onRefused: (message: string) => void;
};

/** Longer than the worker waits for a device's first picture. */
const OPEN_MS = 60_000;
/** Longer than the worker takes to answer a hold. */
const HOLD_MS = 15_000;
const SEND_MS = 10_000;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

function stateAfter(target: LiveTarget, end: LiveEnd): LiveState {
	switch (end.kind) {
		case "superseded":
			return { kind: "superseded", target };
		case "lease-over":
			return { kind: "ended", target, reason: end.reason };
		case "failed":
			return { kind: "failed", target, message: end.message, retry: true };
		case "closed":
			return { kind: "failed", target, message: "The live view stopped.", retry: true };
	}
}

function stateRefused(target: LiveTarget, { code, message }: Extract<LiveOpenResult, { success: false }>["error"]) {
	switch (code) {
		case "not-leased-here":
			return { kind: "ended", target, reason: "not-leased" } as const;
		case "update-needed":
			return { kind: "update-needed", target } as const;
		case "unsupported":
			return { kind: "failed", target, message, retry: false } as const;
		case "failed":
			return { kind: "failed", target, message, retry: true } as const;
	}
}

/**
 * One live view in this page. It holds its stream only while the page is on screen, and once a stream is over it
 * never starts another by itself: a newer view elsewhere may have the device.
 */
export function createLiveController(deps: LiveDeps): LiveController {
	let state: LiveState = { kind: "off" };
	let viewId: string | undefined;
	let sender: Sender | undefined;
	let join = createUnitJoiner();
	let fresh = true;

	const show = (next: LiveState) => {
		state = next;
		deps.onState(next);
	};
	const tell = (name: string, input: JsonValue) => void deps.request(name, input, SEND_MS).catch(() => undefined);

	/** Forgets the stream; what it still sends is ignored. */
	function leave(): void {
		sender?.close();
		sender = undefined;
		viewId = undefined;
	}
	function finish(id: string, next: LiveState): void {
		if (viewId !== id) return;
		leave();
		show(next);
	}

	async function holdOnce(id: string): Promise<LiveHold> {
		for (;;) {
			try {
				return (await deps.request(LIVE.hold, { viewId: id }, HOLD_MS)) as LiveHold;
			} catch (error) {
				const wait = retryAfter(error);
				if (wait === undefined) return { kind: "failed", message: messageOf(error) };
				await deps.sleep(wait);
			}
		}
	}

	function look(): void {
		if (viewId === undefined || state.kind !== "live" || deps.visible()) return;
		tell(LIVE.close, { viewId });
		finish(viewId, { kind: "paused", target: state.target });
	}

	async function hold(id: string, target: LiveTarget): Promise<void> {
		for (;;) {
			look();
			if (viewId !== id) return;
			const answer = await holdOnce(id);
			if (answer.kind !== "live") return finish(id, stateAfter(target, answer));
		}
	}

	async function open(id: string, target: LiveTarget): Promise<void> {
		const { workspaceId, leaseId } = target;
		let answer: LiveOpenResult;
		try {
			answer = (await deps.request(LIVE.open, { workspaceId, leaseId, viewId: id }, OPEN_MS)) as LiveOpenResult;
		} catch (error) {
			answer = { success: false, error: { code: "failed", message: messageOf(error) } };
		}
		if (viewId !== id) return;
		if (!answer.success) return finish(id, stateRefused(target, answer.error));
		sender = createSender({
			send: (frames) => deps.request(LIVE.input, { viewId: id, frames }, SEND_MS),
			sleep: deps.sleep,
			onLost: (error) => deps.onRefused(messageOf(error)),
		});
		show({ kind: "live", target, device: answer.data });
		await hold(id, target);
	}

	function start(target: LiveTarget): void {
		if (viewId) tell(LIVE.close, { viewId });
		leave();
		const id = deps.newId();
		viewId = id;
		join = createUnitJoiner();
		fresh = true;
		show({ kind: "connecting", target });
		void open(id, target);
	}

	return {
		start,
		again() {
			if (state.kind !== "off") start(state.target);
		},
		stop() {
			if (viewId) tell(LIVE.close, { viewId });
			leave();
			if (state.kind !== "off") show({ kind: "off" });
		},
		look,
		leased(leaseIds) {
			// A device shut down on release goes before its lease does, so its stream only knows that it broke.
			if (state.kind !== "failed" && state.kind !== "superseded" && state.kind !== "paused") return;
			if (leaseIds.includes(state.target.leaseId)) return;
			show({ kind: "ended", target: state.target, reason: "not-leased" });
		},
		broken: () => state.kind === "failed",
		frames(post) {
			if (post.viewId !== viewId) return;
			const units = join(post.units);
			if (units.length > 0) {
				deps.onUnits(units, fresh);
				fresh = false;
			}
			if (post.drawn) deps.onDrawn(post.drawn);
			if (post.refused) deps.onRefused(post.refused);
		},
		send: (frame) => sender?.push(frame),
		ask(what) {
			if (viewId) tell(LIVE.ask, { viewId, what });
		},
	};
}
