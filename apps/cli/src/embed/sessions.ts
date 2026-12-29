import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { type PidAlive, processAlive } from "@delacour/warden-core/liveness";
import { privateTmpDir } from "@delacour/warden-core/private-fs";
import { androidTools } from "@delacour/warden-core/providers/android";
import type { AuReader } from "@delacour/warden-e2e/driver/android/stream/au-framing";
import type { DeviceStream } from "@delacour/warden-e2e/driver/device-stream";
import type { Driver, DriverError } from "@delacour/warden-e2e/driver/driver.types";
import type { TouchScreen } from "@delacour/warden-e2e/driver/live-touch";
import { avcCodecOf } from "@delacour/warden-embed/codec";
import { type AsyncResult, ok, type Result } from "@delacour/warden-types/result";
import type { UiDevice } from "../agent-ui/device";
import type { CommandContext } from "../context";
import type { LiveInput } from "../stream/input";
import { type OpenedStream, openLeasedDriver, openStreamService } from "../stream/open-device";
import { holds, sweepHolders, takeHold } from "./holder";
import { type LeaseWatch, openableDevice, viewableLeases, watchLease } from "./leases";
import { createUnitRing, type UnitRing } from "./ring";
import { createScreenTurn, readDisplayRotation, type ScreenTurn } from "./screen-turn";
import type { EmbedError, EmbedSessions, FrameBatch, FramesRequest, InputRefusal, Opened, OpenRequest } from "./types";
import { type ConnectUnits, connectUnitSocket } from "./unit-socket";

/** What the sessions reach the device through; tests inject every one. */
export type EmbedDeps = {
	openDriver?: (ctx: CommandContext, device: UiDevice) => Promise<Result<Driver, string>>;
	openStream?: (ctx: CommandContext, device: UiDevice) => Promise<Result<OpenedStream, DriverError>>;
	connectUnits?: ConnectUnits;
	/** whether a lease holder's process runs (default: a signal 0 probe) */
	pidAlive?: PidAlive;
	/** how often a session checks its lease and whether it was superseded (default 500) */
	tickMs?: number;
	/** a session nobody asked for frames for this long ends (default 10 000; 0 = never) */
	idleMs?: number;
	/** how long to look for the lease's end after the stream closed by itself, before calling it failed (default 1000) */
	eofGraceMs?: number;
	/** the most a session's teardown may take before its driver closes (default 1000) */
	closeWaitMs?: number;
	/** the most the driver's close may take: in-process on Android it puts the device's settings back (default 10 000) */
	driverWaitMs?: number;
};

const FPS = 60;
const MAX_EDGE = 1280;
const BEAT_MS = 1_000;
/** a reader without a decodable unit asks for a key at most this often */
const KEY_ASK_MS = 500;

type Over = Exclude<FrameBatch, { state: "live" }>;

/** What `open` builds up, so a failure half way closes exactly what is there. */
type Parts = {
	driver?: Driver;
	opened?: OpenedStream;
	stream?: DeviceStream;
	units?: { close(): void };
	input?: LiveInput;
};

type Session = {
	id: string;
	leaseId: string;
	lease: LeaseWatch;
	/** a user's shell holds the lease: it is never extended here */
	borrowed: boolean;
	ring: UnitRing;
	parts: Parts;
	over: Over | undefined;
	/** the device closed the stream by itself: whatever encodes now is not this session's */
	eof: boolean;
	/** set once the teardown started */
	torn: Promise<void> | undefined;
	inputs: Promise<unknown>;
	/** what the frame being applied was refused for */
	refused: InputRefusal[];
	/** frame calls waiting for something to change */
	wakes: Set<() => void>;
	polls: number;
	askedAt: number;
	beatAt: number;
	keyAskedAt: number;
	timer: ReturnType<typeof setInterval> | undefined;
};

const clock = () => performance.now();

const failure = (code: EmbedError["code"], message: string) => ({ success: false as const, error: { code, message } });
const noSession = () => failure("NO_SESSION", "no such stream session: it was closed, or nobody asked it for frames");

function driverFailure(error: DriverError) {
	return failure(error.code === "E_UNSUPPORTED" ? "UNSUPPORTED" : "SOURCE", error.message);
}

/** `work`, or nothing once `ms` passed: a helper that is going away must not hold a teardown up. */
async function atMost(ms: number, work: Promise<unknown> | undefined): Promise<void> {
	if (work === undefined) return;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<void>((resolve) => {
		timer = setTimeout(resolve, ms);
	});
	await Promise.race([work.catch(() => undefined), late]);
	clearTimeout(timer);
}

/** Resolves at the next `wake`, or after `ms`. */
function changed(session: Session, ms: number): Promise<void> {
	return new Promise((resolve) => {
		const done = () => {
			clearTimeout(timer);
			session.wakes.delete(done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		session.wakes.add(done);
	});
}

function wake(session: Session): void {
	for (const waiting of [...session.wakes]) waiting();
}

/** The access unit socket's bytes into the ring. */
function unitSink(session: Session, reader: AuReader, onBroken: (message: string) => void) {
	return (bytes: Uint8Array) => {
		for (const unit of reader.push(bytes)) {
			const key = (unit.flags & 1) !== 0;
			const codec = key ? avcCodecOf(unit.data) : undefined;
			session.ring.push({
				key,
				ptsUs: Number(unit.ptsMicros),
				...(codec !== undefined ? { codec } : {}),
				data: Buffer.from(unit.data).toString("base64"),
			});
		}
		if (reader.oversize !== undefined)
			onBroken(`the stream sent a unit of ${reader.oversize} bytes: its framing is lost`);
		wake(session);
	};
}

export function createEmbedSessions(ctx: CommandContext, deps: EmbedDeps = {}): EmbedSessions {
	const pidAlive = deps.pidAlive ?? processAlive;
	const tickMs = deps.tickMs ?? 500;
	const idleMs = deps.idleMs ?? 10_000;
	const closeWaitMs = deps.closeWaitMs ?? 1_000;
	const driverWaitMs = deps.driverWaitMs ?? 10_000;
	const sessions = new Map<string, Session>();
	const opening = new Set<Promise<unknown>>();
	const closing = new Set<Promise<void>>();
	let closedAll = false;

	const log = (line: string) => ctx.err(`warden: device stream: ${line}`);
	const isHolder = (session: Session) => holds(ctx.env, session.leaseId, session.id);

	/**
	 * Only the holder stops the device's shared stream, and only while it is still the one running: after a newer
	 * viewer took over, a stop would end that viewer's stream. An encoder of this process's own always stops.
	 */
	const mayStop = (session: Session) => session.parts.opened?.encoder === "own" || (!session.eof && isHolder(session));

	/**
	 * Each step has its own share of `closeWaitMs`, so an input that hangs never keeps the encoder running. The driver's
	 * close gets longer: the process may exit after it, and what it did not put back by then stays on the device.
	 */
	const dismantle = async (session: Session): Promise<void> => {
		const { driver, opened, stream, units, input } = session.parts;
		units?.close();
		await atMost(closeWaitMs / 4, session.inputs);
		await Promise.all([
			atMost(closeWaitMs / 2, input?.end()),
			atMost(closeWaitMs / 2, stream !== undefined && mayStop(session) ? stream.stop() : undefined),
		]);
		await Promise.all([atMost(closeWaitMs / 4, opened?.close()), atMost(driverWaitMs, driver?.close())]);
	};

	const teardown = (session: Session): Promise<void> => {
		clearInterval(session.timer);
		if (session.torn === undefined) {
			const work = dismantle(session).finally(() => closing.delete(work));
			closing.add(work);
			session.torn = work;
		}
		return session.torn;
	};

	const finish = (session: Session, over: Over): void => {
		if (session.over !== undefined) return;
		session.over = over;
		void teardown(session);
		wake(session);
	};

	/** Whether the lease or the hold on it ended; `finish`es the session when so. */
	const check = (session: Session): void => {
		if (session.over !== undefined) return;
		const gone = session.lease.gone();
		if (gone !== undefined) finish(session, { state: "lease_gone", reason: gone });
		else if (!isHolder(session)) finish(session, { state: "superseded" });
	};

	const remove = (session: Session): Promise<void> => {
		sessions.delete(session.id);
		session.over ??= { state: "failed", message: "closed" };
		wake(session);
		return teardown(session);
	};

	const tick = (session: Session): void => {
		check(session);
		const idle = idleMs > 0 && session.polls === 0 && clock() - session.askedAt > idleMs;
		if (idle) void remove(session);
	};

	/** The device ended the stream: a newer viewer, the lease's end (its helper went first), or something else took it. */
	const onEof = async (session: Session): Promise<void> => {
		session.eof = true;
		const until = clock() + (deps.eofGraceMs ?? 1_000);
		for (;;) {
			check(session);
			if (session.over !== undefined || clock() >= until) break;
			await Bun.sleep(Math.min(50, tickMs));
		}
		finish(session, {
			state: "failed",
			message: "the device ended this stream: another viewer such as warden view took it, or its helper stopped",
		});
	};

	const newSession = (device: UiDevice): Session => ({
		id: randomBytes(9).toString("hex"),
		leaseId: device.lease.id,
		lease: watchLease(ctx, device.lease, pidAlive),
		borrowed: device.action === "borrowed",
		ring: createUnitRing(),
		parts: {},
		over: undefined,
		eof: false,
		torn: undefined,
		inputs: Promise.resolve(),
		refused: [],
		wakes: new Set(),
		polls: 0,
		askedAt: clock(),
		beatAt: Number.NEGATIVE_INFINITY,
		keyAskedAt: Number.NEGATIVE_INFINITY,
		timer: undefined,
	});

	/** Android takes pixels as the display is turned now; the viewer's points are always the upright device's. */
	const turnOf = async (device: UiDevice, upright: TouchScreen): Promise<ScreenTurn | undefined> => {
		if (device.platform !== "android") return undefined;
		const turn = createScreenTurn({
			upright,
			read: () => readDisplayRotation(ctx.exec, androidTools(ctx.env).adb, device.udid),
			now: clock,
			sleep: (ms) => Bun.sleep(ms),
		});
		await turn.look();
		return turn;
	};

	const openInput = async (
		session: Session,
		device: UiDevice,
		driver: Driver,
		watch: boolean
	): Promise<Result<Opened["screen"], EmbedError>> => {
		const health = await driver.health();
		if (!health.success) return failure("SOURCE", `cannot read the screen size: ${health.error.message}`);
		const { canLiveTouch } = await import("@delacour/warden-e2e/driver/live-touch");
		const { liveInput, touchScreenOf } = await import("../stream/input");
		const turn = await turnOf(device, touchScreenOf(device.platform, health.data.screen));
		const screen = touchScreenOf(device.platform, health.data.screen);
		// iOS takes points as the app in front draws itself: a landscape one's run along the long side both ways
		const side = Math.max(screen.width, screen.height);
		const reach = device.platform === "ios" ? { ...screen, width: side, height: side } : screen;
		session.parts.input = liveInput({
			driver: {
				pressButton: (button) => driver.pressButton(button),
				openUrl: (url) => driver.app.openUrl(url),
				typeText: (text) => driver.typeText(text),
				key: (key) => driver.key(key),
				location: (op) => driver.location(op),
				orientation: async (set) => {
					const done = await driver.orientation(set);
					void turn?.follow();
					return done;
				},
			},
			live: canLiveTouch(driver) ? driver : undefined,
			screen: reach,
			log,
			refuse: (type, message) => session.refused.push({ type, message }),
			watch,
			turned: turn?.screen,
			watchReason: "watch only",
		});
		return ok({ width: screen.width, height: screen.height });
	};

	/** Take the lease's stream over, then start it: in that order, so whoever had it knows before its socket closes. */
	const startStream = async (
		session: Session,
		device: UiDevice,
		opened: OpenedStream,
		request: OpenRequest
	): Promise<Result<void, EmbedError>> => {
		const { openDeviceStream } = await import("@delacour/warden-e2e/driver/device-stream");
		const { AuReader } = await import("@delacour/warden-e2e/driver/android/stream/au-framing");
		sweepHolders(ctx.env, (leaseId) => ctx.store().getLease(leaseId) !== undefined);
		const held = takeHold(ctx.env, session.leaseId, {
			sessionId: session.id,
			viewerId: request.viewerId,
			pid: process.pid,
			at: ctx.now(),
		});
		if (!held.success) return failure("SOURCE", held.error);
		const stream = await openDeviceStream(device.platform, opened.service, {
			fps: request.fps ?? FPS,
			maxEdge: request.maxEdge ?? MAX_EDGE,
			...(request.bitrate !== undefined ? { bitrate: request.bitrate } : {}),
			// each process encodes for itself here: sharing the default path would unlink another viewer's socket
			...(opened.encoder === "own" ? { path: join(privateTmpDir(), `embed-${session.id}.sock`) } : {}),
		});
		if (!stream.success) return driverFailure(stream.error);
		session.parts.stream = stream.data;
		const units = await (deps.connectUnits ?? connectUnitSocket)(stream.data.auSocket, {
			data: unitSink(session, new AuReader(), (message) => finish(session, { state: "failed", message })),
			end: () => void onEof(session),
		});
		if (!units.success) return failure("SOURCE", `cannot read the stream: ${units.error}`);
		session.parts.units = units.data;
		const key = await stream.data.keyframe();
		if (!key.success) log(`stream.keyframe failed: ${key.error.message}`);
		return ok(undefined);
	};

	const build = async (session: Session, device: UiDevice, request: OpenRequest): AsyncResult<Opened, EmbedError> => {
		const watch = request.watch === true;
		const driver = await (deps.openDriver ?? openLeasedDriver)(ctx, device);
		if (!driver.success) return failure("SOURCE", `cannot open ${device.udid}: ${driver.error}`);
		session.parts.driver = driver.data;
		const screen = await openInput(session, device, driver.data, watch);
		if (!screen.success) return screen;
		const opened = await (deps.openStream ?? openStreamService)(ctx, device);
		if (!opened.success) return driverFailure(opened.error);
		session.parts.opened = opened.data;
		if (closedAll) return noSession();
		const started = await startStream(session, device, opened.data, request);
		if (!started.success) return started;
		if (closedAll) return noSession();
		return ok({
			sessionId: session.id,
			leaseId: session.leaseId,
			platform: device.platform,
			name: device.name ?? device.udid,
			screen: screen.data,
			watch,
		});
	};

	const open = async (request: OpenRequest): AsyncResult<Opened, EmbedError> => {
		if (closedAll) return noSession();
		const device = openableDevice(ctx, request.leaseId, request.owner, pidAlive, { force: request.force });
		if (!device.success) return device;
		const session = newSession(device.data);
		const built = await build(session, device.data, request);
		if (!built.success) {
			await teardown(session);
			return built;
		}
		session.askedAt = clock();
		sessions.set(session.id, session);
		if (session.over === undefined) {
			session.timer = setInterval(() => tick(session), tickMs);
			// superseded while it was starting: the viewer hears it from its first `frames`
			check(session);
		}
		return built;
	};

	const askForKey = (session: Session): void => {
		if (clock() - session.keyAskedAt < KEY_ASK_MS) return;
		session.keyAskedAt = clock();
		void session.parts.stream?.keyframe().catch((error: unknown) => log(`stream.keyframe threw: ${String(error)}`));
	};

	const beat = (session: Session): void => {
		if (session.borrowed || session.over !== undefined || clock() - session.beatAt < BEAT_MS) return;
		session.beatAt = clock();
		session.lease.beat();
	};

	const collect = async (session: Session, request: FramesRequest): Promise<FrameBatch> => {
		const until = clock() + request.waitMs;
		let batched = request.batchMs <= 0;
		for (;;) {
			check(session);
			beat(session);
			if (session.over !== undefined) return session.over;
			const read = session.ring.read(request.since, request.maxBytes);
			if (read.needsKey) askForKey(session);
			const left = until - clock();
			if (read.units.length > 0) {
				if (batched) return { state: "live", units: read.units, dropped: read.dropped };
				batched = true;
				await Bun.sleep(request.batchMs);
			} else if (left <= 0) return { state: "live", units: [], dropped: 0 };
			else await changed(session, Math.min(left, BEAT_MS));
		}
	};

	const frames = async (request: FramesRequest): AsyncResult<FrameBatch, EmbedError> => {
		const session = sessions.get(request.sessionId);
		if (session === undefined) return noSession();
		session.polls++;
		try {
			const batch = await collect(session, request);
			return sessions.has(session.id) ? ok(batch) : noSession();
		} finally {
			session.polls--;
			session.askedAt = clock();
		}
	};

	const applyInput = async (session: Session, frame: string): AsyncResult<{ refused: InputRefusal[] }, EmbedError> => {
		// the device may already be someone else's: look now, not at the last tick
		check(session);
		if (session.over?.state === "lease_gone") return failure("LEASE_GONE", `lease ${session.leaseId} has ended`);
		if (session.over !== undefined) return noSession();
		if (isScreenshot(frame))
			return ok({ refused: [{ type: "screenshot", message: "screenshots are not available here" }] });
		session.refused = [];
		await session.parts.input?.apply(frame);
		return ok({ refused: session.refused });
	};

	const input: EmbedSessions["input"] = ({ sessionId, frame }) => {
		const session = sessions.get(sessionId);
		if (session === undefined) return Promise.resolve(noSession());
		const applied = session.inputs.then(() => applyInput(session, frame));
		session.inputs = applied;
		return applied;
	};

	return {
		list: (owner) => viewableLeases(ctx, owner, pidAlive),
		open(request) {
			const work = open(request);
			opening.add(work);
			void work.finally(() => opening.delete(work));
			return work;
		},
		frames,
		input,
		async keyframe(sessionId) {
			const stream = sessions.get(sessionId)?.parts.stream;
			if (stream === undefined) return noSession();
			const asked = await stream.keyframe();
			return asked.success ? ok(undefined) : driverFailure(asked.error);
		},
		async close(sessionId) {
			const session = sessions.get(sessionId);
			if (session === undefined) return noSession();
			await remove(session);
			return ok(undefined);
		},
		async closeAll() {
			closedAll = true;
			await Promise.all([...opening]);
			for (const session of [...sessions.values()]) void remove(session);
			await Promise.all([...closing]);
		},
	};
}

/** `liveInput` answers a screenshot on a side channel this service has none of. */
function isScreenshot(frame: string): boolean {
	try {
		const parsed: unknown = JSON.parse(frame);
		return typeof parsed === "object" && parsed !== null && Reflect.get(parsed, "type") === "screenshot";
	} catch {
		return false;
	}
}
