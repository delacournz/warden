import { realpathSync, statSync, unlinkSync } from "node:fs";
import { join, sep } from "node:path";
import { checkAppId } from "@delacour/warden-core/builds/app-id";
import { cameraFeedDir } from "@delacour/warden-core/conditions/camera-media";
import { ensureSocketDir, listenOwnerOnly, restrictSocket, type SocketScope } from "@delacour/warden-core/private-fs";
import { wardenHome } from "@delacour/warden-core/store";
import { err, ok, type Result } from "@delacour/warden-types/result";
import { DEVICE_LOG_OP, type DeviceLogService } from "../../devtools/device-log";
import type { Driver, DriverError, DriverResult, Logger, Platform } from "../driver.types";
import { driverError } from "../errors";
import { createLineSplitter, MAX_LINE_BYTES } from "../ios/simd-protocol";
import {
	APP_OPS,
	type AppOp,
	argsFromWire,
	DRIVER_OPS,
	type DriverOp,
	isRemoteOp,
	isStreamOp,
	type LocalAlertIn,
	type LogOp,
	OPTIONAL_OPS,
	type OptionalOp,
	oversizeScreenshot,
	REMOTE_PROTOCOL,
	type ReadyEvent,
	type RemoteResponse,
	requestSchema,
	type StreamOp,
	screenshotToWire,
	snapshotFromWire,
	snapshotToWire,
	type WireSnapshot,
} from "./remote-protocol";

/** What every served driver takes, whatever carries the bytes. */
type ServiceOptions = {
	driver: Driver;
	/** a client asked for `shutdown` (it was acknowledged first) */
	onShutdown?: () => void;
	/** how long `stop()` waits for the op in flight before it goes on (default 5000) */
	stopWaitMs?: number;
	/** close the driver on `stop()` (default true) */
	closeDriver?: boolean;
	/** tell clients to answer `alertIn` themselves this way */
	alertIn?: LocalAlertIn;
	/** answers `stream.*` (`remote-protocol.ts` `STREAM_OPS`); absent = they are `E_UNSUPPORTED` */
	stream?: StreamService;
	/** answers `nativeLog.window` (`devtools/device-log.ts`); absent = it is `E_UNSUPPORTED` */
	deviceLog?: DeviceLogService;
	/**
	 * Check every request's arguments against {@link ARG_POLICY}, with these as the only places a file may come
	 * from. Absent = unchecked (the local socket server; the stdio server always checks, see `serveDriverStdio`).
	 */
	pathRoots?: PathRoots;
	/**
	 * Whether the caller still holds the device (its lease), asked before every op but `shutdown`, when the op is
	 * about to run. Once it says no, the op is answered {@link leaseLost} and that client's channel ends: a channel
	 * never outlives the lease it was opened for. Absent = never asked (the local socket server).
	 */
	held?: () => boolean;
	/** driver ops queued or running past which a request is refused at once (default {@link MAX_QUEUED_OPS}) */
	maxQueued?: number;
	/** longest request line; past it the client is dropped (default {@link MAX_LINE_BYTES}, 8 MiB) */
	maxLineBytes?: number;
	log?: Logger;
};

/**
 * Driver ops (all connections together) that may wait behind the one running. Ops run one at a time and a
 * well-behaved client keeps one or two in flight; past this many a request is answered `E_BAD_REQUEST` (busy,
 * retryable) at once instead of growing the queue without end.
 */
export const MAX_QUEUED_OPS = 64;

/** The device's live video behind `stream.*`; replies are the iOS helper's shapes. */
export type StreamService = {
	start(params: Record<string, unknown>): DriverResult<unknown>;
	keyframe(): DriverResult<unknown>;
	stats(): DriverResult<unknown>;
	stop(): DriverResult<unknown>;
};

/** Where a served driver may read a file named by a caller. */
export type PathRoots = {
	/** `<WARDEN_HOME>/uploads`: builds `__host-recv` checked and moved into `uploads/<hash>/<name>` */
	uploads: string;
	/** this lease's staging dir (the device's camera dir): camera feeds and gpx tracks */
	staging: string;
};

/** The roots on this machine for device `id`: `<WARDEN_HOME>/uploads` and `<WARDEN_HOME>/camera/<id>`. */
export function defaultPathRoots(id: string, env: Record<string, string | undefined> = process.env): PathRoots {
	const home = wardenHome(env);
	return { uploads: join(home, "uploads"), staging: cameraFeedDir(home, id) };
}

/** Every op a served driver answers besides the control ops. */
export type ServedOp = DriverOp | OptionalOp | `app.${AppOp}` | StreamOp | LogOp;

/**
 * How one op's arguments are checked before the driver sees them. Every kind also refuses a path-like key
 * (`path`, `file`, `dir`, `…Path`, `…File`, `…Dir`) anywhere in the arguments that the policy does not declare.
 * - `plain`: no argument names a file;
 * - `opaque`: the listed arguments are data for the app or the client's own snapshot (a push payload, a launch's
 *   args and env, `readA11y`'s snapshot), never read as a path, so not scanned;
 * - `noPath`: argument `arg` may not carry `path` (the reply carries the bytes instead);
 * - `upload`: argument `arg` is a path to an upload, `uploads/<hash>/<name>` once resolved;
 * - `staged`: each key path `at` inside argument `arg`, when present, is a file in the staging dir once resolved.
 */
export type ArgPolicy =
	| { kind: "plain" }
	| { kind: "opaque"; args: readonly number[] }
	| { kind: "noPath"; arg: number }
	| { kind: "upload"; arg: number }
	| { kind: "staged"; arg: number; at: readonly (readonly string[])[] };

const PLAIN: ArgPolicy = { kind: "plain" };

/** One entry per served op: a new op does not compile until it has one. */
export const ARG_POLICY = {
	health: PLAIN,
	snapshot: PLAIN,
	elementAtPoint: PLAIN,
	tap: PLAIN,
	longPress: PLAIN,
	swipe: PLAIN,
	drag: PLAIN,
	pinch: PLAIN,
	rotate: PLAIN,
	gesture: PLAIN,
	typeText: PLAIN,
	key: PLAIN,
	pressButton: PLAIN,
	screenshot: { kind: "noPath", arg: 0 },
	orientation: PLAIN,
	settle: PLAIN,
	alert: PLAIN,
	appearance: PLAIN,
	clipboard: PLAIN,
	network: PLAIN,
	networkFaults: PLAIN,
	location: { kind: "staged", arg: 0, at: [["path"]] },
	clock: PLAIN,
	permissions: PLAIN,
	timezone: PLAIN,
	locale: PLAIN,
	a11y: PLAIN,
	battery: PLAIN,
	keyboard: PLAIN,
	keyboardState: PLAIN,
	dismissKeyboard: PLAIN,
	memoryWarning: PLAIN,
	push: { kind: "opaque", args: [0] },
	biometrics: PLAIN,
	camera: {
		kind: "staged",
		arg: 0,
		at: [
			["back", "path"],
			["front", "path"],
		],
	},
	passkeys: PLAIN,
	pressKeyRepeat: PLAIN,
	selectAll: PLAIN,
	setText: PLAIN,
	alertOn: PLAIN,
	isFrontmost: PLAIN,
	readA11y: { kind: "opaque", args: [0] },
	a11yEvents: PLAIN,
	auditNatively: PLAIN,
	screenReaderState: PLAIN,
	screenReaderNext: PLAIN,
	screenReaderPrev: PLAIN,
	screenReaderActivate: PLAIN,
	screenReaderFocused: PLAIN,
	screenReaderSpoken: PLAIN,
	pressElement: PLAIN,
	scrollElement: PLAIN,
	touchDown: PLAIN,
	touchMove: PLAIN,
	touchUp: PLAIN,
	touchCancel: PLAIN,
	"app.launch": { kind: "opaque", args: [1] },
	"app.terminate": PLAIN,
	"app.openUrl": PLAIN,
	"app.install": { kind: "upload", arg: 0 },
	"app.uninstall": PLAIN,
	"app.isInstalled": PLAIN,
	"app.isRunning": PLAIN,
	"app.clearData": PLAIN,
	"stream.start": { kind: "noPath", arg: 0 },
	"stream.keyframe": PLAIN,
	"stream.stats": PLAIN,
	"stream.stop": PLAIN,
	"nativeLog.window": PLAIN,
} as const satisfies Record<ServedOp, ArgPolicy>;

function policyOf(op: string): ArgPolicy | undefined {
	return Object.hasOwn(ARG_POLICY, op) ? (ARG_POLICY as Record<string, ArgPolicy>)[op] : undefined;
}

/** `path`, `file`, `dir`, or a camelCase name ending in one (`configFile`); case-sensitive, so `PROFILE` is not one */
const PATH_LIKE = /^(?:path|file|dir|directory)$|[a-z0-9](?:Path|File|Dir|Directory)$/;

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The first path-like key in `value` whose key path is not in `allowed`, as `a.b.c`. */
function undeclaredPathKey(value: unknown, trail: string, allowed: ReadonlySet<string>): string | undefined {
	if (Array.isArray(value)) {
		for (const [i, item] of value.entries()) {
			const hit = undeclaredPathKey(item, `${trail}.${i}`, allowed);
			if (hit !== undefined) return hit;
		}
		return undefined;
	}
	if (!isRecord(value)) return undefined;
	for (const [key, item] of Object.entries(value)) {
		const at = `${trail}.${key}`;
		if (PATH_LIKE.test(key) && !allowed.has(at)) return at;
		const hit = undeclaredPathKey(item, at, allowed);
		if (hit !== undefined) return hit;
	}
	return undefined;
}

/** `candidate` resolved (symlinks and `..` followed), when it exists and lies inside `root` (resolved too). */
function resolvedInside(root: string, candidate: string): string | undefined {
	try {
		const base = realpathSync(root);
		const real = realpathSync(candidate);
		return real.startsWith(base + sep) ? real : undefined;
	} catch {
		return undefined;
	}
}

const UPLOAD_HASH = /^[0-9a-f]{64}$/;

/** An upload's resolved path: exactly `uploads/<hash>/<name>`, never a scratch dir or anything deeper. */
function uploadPath(roots: PathRoots, candidate: unknown): string | undefined {
	if (typeof candidate !== "string" || candidate === "") return undefined;
	const real = resolvedInside(roots.uploads, candidate);
	if (real === undefined) return undefined;
	const rest = real.slice(realpathSync(roots.uploads).length + 1).split(sep);
	const [hash, name] = rest;
	if (rest.length !== 2 || hash === undefined || name === undefined) return undefined;
	return UPLOAD_HASH.test(hash) && !name.startsWith(".") ? real : undefined;
}

/** A staged file's resolved path: a regular file inside the staging dir. */
function stagedPath(roots: PathRoots, candidate: unknown): string | undefined {
	if (typeof candidate !== "string" || candidate === "") return undefined;
	const real = resolvedInside(roots.staging, candidate);
	if (real === undefined) return undefined;
	try {
		return statSync(real).isFile() ? real : undefined;
	} catch {
		return undefined;
	}
}

/** Replace the value at `keys` inside `value` (a copy); `value` unchanged where the path is absent. */
function withValueAt(value: unknown, keys: readonly string[], next: string): unknown {
	const [head, ...rest] = keys;
	if (head === undefined || !isRecord(value) || !(head in value)) return value;
	return { ...value, [head]: rest.length === 0 ? next : withValueAt(value[head], rest, next) };
}

function valueAt(value: unknown, keys: readonly string[]): unknown {
	let at = value;
	for (const key of keys) {
		if (!isRecord(at) || !(key in at)) return undefined;
		at = at[key];
	}
	return at;
}

/** the `app.*` ops whose first argument is an app id (`app.install` takes a path, `app.openUrl` a URL) */
const APP_ID_OPS: ReadonlySet<string> = new Set([
	"app.launch",
	"app.terminate",
	"app.uninstall",
	"app.isInstalled",
	"app.isRunning",
	"app.clearData",
] satisfies `app.${AppOp}`[]);

/** Why `op`'s app id is refused, if it takes one: it reaches `simctl` / `adb` here, so it has the platform's shape. */
function appIdRefusal(op: string, args: readonly unknown[], platform: Platform): string | undefined {
	if (!APP_ID_OPS.has(op)) return undefined;
	const [id] = args;
	if (typeof id !== "string") return `\`${op}\` needs an app id`;
	const checked = checkAppId(id, platform, op);
	return checked.success ? undefined : checked.error;
}

/**
 * The arguments `op` may run with under `roots`: paths resolved to where they really are, or why the request is
 * refused. A caller never chooses where the host writes, and reads only from what it uploaded or staged; an app id
 * has the shape of `platform`'s (`checkAppId`), as one given on this machine's command line must.
 */
export function checkArgs(
	op: string,
	args: readonly unknown[],
	roots: PathRoots,
	platform: Platform
): Result<unknown[], string> {
	const policy = policyOf(op);
	if (policy === undefined) return err(`\`${op}\` has no argument policy`);
	const appId = appIdRefusal(op, args, platform);
	if (appId !== undefined) return err(appId);
	const applied = applyPolicy(op, policy, [...args], roots);
	if (!applied.success) return applied;
	const { out, allowed, opaque } = applied.data;
	for (const [i, value] of out.entries()) {
		if (opaque.includes(i)) continue;
		const hit = undeclaredPathKey(value, `.${i}`, allowed);
		if (hit !== undefined) return err(`\`${op}\` does not take a path (${hit.slice(1)})`);
	}
	return ok(out);
}

type Applied = { out: unknown[]; allowed: ReadonlySet<string>; opaque: readonly number[] };

/** `policy`'s own check on `out` (changed in place): resolved paths, and which keys the scan may then skip. */
function applyPolicy(op: string, policy: ArgPolicy, out: unknown[], roots: PathRoots): Result<Applied, string> {
	switch (policy.kind) {
		case "plain":
			return ok({ out, allowed: new Set(), opaque: [] });
		case "opaque":
			return ok({ out, allowed: new Set(), opaque: policy.args });
		case "noPath": {
			const value = out[policy.arg];
			if (isRecord(value) && value.path !== undefined && value.path !== null) {
				return err(`\`${op}\` takes no path here: the reply carries the data`);
			}
			return ok({ out, allowed: new Set(), opaque: [] });
		}
		case "upload": {
			const real = uploadPath(roots, out[policy.arg]);
			if (real === undefined) return err(`\`${op}\` installs only a build uploaded to this host`);
			out[policy.arg] = real;
			return ok({ out, allowed: new Set(), opaque: [] });
		}
		case "staged":
			return applyStaged(op, policy, out, roots);
	}
}

function applyStaged(
	op: string,
	policy: Extract<ArgPolicy, { kind: "staged" }>,
	out: unknown[],
	roots: PathRoots
): Result<Applied, string> {
	const allowed = new Set<string>();
	for (const keys of policy.at) {
		const value = valueAt(out[policy.arg], keys);
		if (value === undefined || value === null) continue;
		const real = stagedPath(roots, value);
		if (real === undefined) return err(`\`${op}\` reads only files staged for this lease (${keys.join(".")})`);
		out[policy.arg] = withValueAt(out[policy.arg], keys, real);
		allowed.add(`.${policy.arg}.${keys.join(".")}`);
	}
	return ok({ out, allowed, opaque: [] });
}

async function runStreamOp(
	stream: StreamService | undefined,
	op: string,
	args: readonly unknown[]
): DriverResult<unknown> {
	if (stream === undefined) {
		return { success: false, error: driverError("E_UNSUPPORTED", `this host serves no stream (\`${op}\`)`) };
	}
	try {
		switch (op) {
			case "stream.start": {
				const params = args[0];
				const record = params !== null && typeof params === "object" ? (params as Record<string, unknown>) : {};
				return await stream.start(record);
			}
			case "stream.keyframe":
				return await stream.keyframe();
			case "stream.stats":
				return await stream.stats();
			default:
				return await stream.stop();
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { success: false, error: driverError("E_INTERNAL", `${op} threw: ${message}`) };
	}
}

async function runLogOp(service: DeviceLogService | undefined, args: readonly unknown[]): DriverResult<unknown> {
	if (service === undefined) {
		return { success: false, error: driverError("E_UNSUPPORTED", `this host reads no device log`) };
	}
	try {
		return await service.window(args[0]);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { success: false, error: driverError("E_INTERNAL", `${DEVICE_LOG_OP} threw: ${message}`) };
	}
}

export type ServeDriverOptions = ServiceOptions & {
	socketPath: string;
	/** where warden's own socket directories are (tests) */
	socketScope?: SocketScope;
	/** call `onIdle` once no client has been connected and no op has run for this long; absent or 0 = never */
	idleMs?: number;
	onIdle?: () => void;
};

export type RemoteServer = {
	socketPath: string;
	/** stop listening, drop every client, wait for the op in flight, close the driver (unless `closeDriver: false`) */
	stop(): Promise<void>;
	/** tests: drop every connection at once, as a crash would, without answering what is in flight */
	drop(): void;
};

/** One client on a byte stream: requests arrive on `input`, replies go to `write` (the process's stdin / stdout). */
export type ServeDriverStdioOptions = ServiceOptions & {
	input: ReadableStream<Uint8Array>;
	/** takes every byte it is given (a stdout writer); never partial */
	write: (bytes: Uint8Array) => void;
};

export type StdioDriverServer = {
	/** resolves when `input` ends (the client went away) or a client asked for `shutdown` */
	finished: Promise<void>;
	/** wait for the op in flight, close the driver (unless `closeDriver: false`) */
	stop(): Promise<void>;
};

type Conn = { write(data: Uint8Array): number; end(): void };

/**
 * Bytes a connection has not taken yet. A socket write can be partial (it returns how much it took), and a snapshot
 * reply is tens of KB, so the rest waits here for `drain`.
 */
type Outbox = { queued: Uint8Array };

type Callable = (...args: unknown[]) => DriverResult<unknown>;

function methodOf(target: object, name: string): Callable | undefined {
	const value: unknown = Reflect.get(target, name);
	return typeof value === "function" ? (value.bind(target) as Callable) : undefined;
}

function isDriverOp(op: string): op is DriverOp {
	return (DRIVER_OPS as readonly string[]).includes(op);
}

function isOptionalOp(op: string): op is OptionalOp {
	return (OPTIONAL_OPS as readonly string[]).includes(op);
}

function isAppOp(op: string): op is AppOp {
	return (APP_OPS as readonly string[]).includes(op);
}

function badRequest(message: string): { success: false; error: DriverError } {
	return { success: false, error: driverError("E_BAD_REQUEST", message) };
}

/** The served driver's method for `op`, or undefined when it has none. */
function resolve(driver: Driver, op: string): Callable | undefined {
	if (op.startsWith("app.")) {
		const name = op.slice(4);
		return isAppOp(name) ? methodOf(driver.app, name) : undefined;
	}
	if (isDriverOp(op) || isOptionalOp(op)) return methodOf(driver, op);
	return undefined;
}

/** Call a served `method` for `op` with wire `args`; its data goes back in wire form. */
async function invoke(method: Callable, op: string, args: readonly unknown[]): DriverResult<unknown> {
	const wireArgs = argsFromWire(args);
	// readA11y takes and returns a snapshot, which crosses the wire without `flat`
	if (op === "readA11y" && wireArgs[0] !== undefined) wireArgs[0] = snapshotFromWire(wireArgs[0] as WireSnapshot);
	const result = await method(...wireArgs);
	// auditNatively answers a plain NativeAuditResult (a missing engine is `skipped`, never an error)
	if (op === "auditNatively") return { success: true, data: result };
	if (!result.success) return result;
	const oversize = op === "screenshot" ? oversizeOf(result.data) : undefined;
	return oversize ? { success: false, error: oversize } : { success: true, data: toWire(op, result.data) };
}

function oversizeOf(shot: unknown): DriverError | undefined {
	const png = isRecord(shot) ? shot.png : undefined;
	return png instanceof Uint8Array ? oversizeScreenshot(png.length) : undefined;
}

/** What crosses the wire for `op`'s data: snapshots without `flat`, screenshots as base64. */
function toWire(op: string, data: unknown): unknown {
	if (data === undefined || data === null || typeof data !== "object") return data;
	if ((op === "snapshot" || op === "readA11y") && "elements" in data && "flat" in data) {
		return snapshotToWire(data as Parameters<typeof snapshotToWire>[0]);
	}
	if (op === "screenshot") return screenshotToWire(data as Parameters<typeof screenshotToWire>[0]);
	return data;
}

/** Run one driver op for the wire: arguments from the wire, the result to it; a throw is `E_INTERNAL`. */
async function runDriverOp(
	driver: Driver,
	op: string,
	args: readonly unknown[],
	log: Logger | undefined
): DriverResult<unknown> {
	const method = resolve(driver, op);
	if (method === undefined) return badRequest(`the served driver has no \`${op}\``);
	try {
		return await invoke(method, op, args);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		log?.(`remote: ${op} threw: ${message}`);
		return { success: false, error: driverError("E_INTERNAL", `${op} threw: ${message}`) };
	}
}

/** What an op is answered once `held` says no: `E_BAD_REQUEST`, not retryable, `detail.reason` `lease_lost`. */
export function leaseLost(): DriverError {
	return driverError("E_BAD_REQUEST", "the lease this device was served under has ended: the channel is closed", {
		retryable: false,
		detail: { reason: "lease_lost" },
	});
}

type DriverService = {
	open(conn: Conn): void;
	data(conn: Conn, chunk: Uint8Array): void;
	drain(conn: Conn): void;
	close(conn: Conn): void;
	/** live connections */
	readonly size: number;
	/** ops queued or running */
	readonly inFlight: number;
	drop(): void;
	/** drop every client, wait for the op in flight (up to `stopWaitMs`), close the driver */
	stop(): Promise<void>;
};

/**
 * The protocol core every transport shares: a `ready` event per connection, ops from all connections run one at a
 * time in arrival order (two `warden ui` calls never interleave on one device), a thrown driver error is `E_INTERNAL`.
 * `onActivity` fires whenever a connection or an op starts or ends (the socket server's idle timer).
 */
function driverService(options: ServiceOptions, onActivity: () => void = () => undefined): DriverService {
	const { driver, log } = options;
	const conns = new Set<Conn>();
	const outboxes = new WeakMap<Conn, Outbox>();
	const splitters = new WeakMap<Conn, ReturnType<typeof createLineSplitter>>();
	const encoder = new TextEncoder();
	let chain: Promise<unknown> = Promise.resolve();
	let inFlight = 0;
	/** driver ops on `chain`, queued or running (stream ops run beside it and are not counted) */
	let queued = 0;
	const maxQueued = options.maxQueued ?? MAX_QUEUED_OPS;

	const ready = (): ReadyEvent => ({
		event: "ready",
		protocol: REMOTE_PROTOCOL,
		platform: driver.platform,
		id: driver.id,
		pid: process.pid,
		capabilities: driver.capabilities,
		optional: OPTIONAL_OPS.filter((op) => methodOf(driver, op) !== undefined),
		...(options.alertIn !== undefined ? { alertIn: options.alertIn } : {}),
		...(options.stream !== undefined ? { stream: true as const } : {}),
	});

	const flush = (conn: Conn) => {
		const box = outboxes.get(conn);
		if (box === undefined || box.queued.length === 0) return;
		try {
			const written = conn.write(box.queued);
			box.queued = written >= box.queued.length ? new Uint8Array(0) : box.queued.slice(Math.max(written, 0));
		} catch (error) {
			log?.(`remote: write failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	};

	const send = (conn: Conn, message: unknown) => {
		const box = outboxes.get(conn);
		if (!conns.has(conn) || box === undefined) return;
		const bytes = encoder.encode(`${JSON.stringify(message)}\n`);
		const merged = new Uint8Array(box.queued.length + bytes.length);
		merged.set(box.queued, 0);
		merged.set(bytes, box.queued.length);
		box.queued = merged;
		flush(conn);
	};

	const checkedArgs = (op: string, args: readonly unknown[]): Result<unknown[], string> => {
		if (options.pathRoots === undefined) return ok([...args]);
		const checked = checkArgs(op, args, options.pathRoots, driver.platform);
		if (!checked.success) log?.(`remote: refused ${op}: ${checked.error}`);
		return checked;
	};

	/** Answer request `id` {@link leaseLost} and end its client's channel. */
	const endLost = (conn: Conn, id: number) => {
		log?.("remote: the lease has ended; closing the channel");
		send(conn, { id, result: { success: false, error: leaseLost() } } satisfies RemoteResponse);
		conns.delete(conn);
		try {
			conn.end();
		} catch {
			// already gone
		}
	};
	const held = (op: string): boolean => op === "shutdown" || options.held === undefined || options.held();

	const run = async (op: string, args: readonly unknown[]): DriverResult<unknown> => {
		if (op === "ping") return { success: true, data: { pid: process.pid } };
		if (op === "shutdown") {
			queueMicrotask(() => options.onShutdown?.());
			return { success: true, data: null };
		}
		const checked = checkedArgs(op, args);
		if (!checked.success) return badRequest(checked.error);
		return runDriverOp(driver, op, checked.data, log);
	};

	const runBeside = async (op: string, args: readonly unknown[]): DriverResult<unknown> => {
		const checked = checkedArgs(op, args);
		if (!checked.success) return badRequest(checked.error);
		return isStreamOp(op) ? runStreamOp(options.stream, op, checked.data) : runLogOp(options.deviceLog, checked.data);
	};

	const onLine = (conn: Conn, line: string) => {
		let raw: unknown;
		try {
			raw = JSON.parse(line);
		} catch {
			log?.("remote: dropped a line that is not JSON");
			return;
		}
		const parsed = requestSchema.safeParse(raw);
		if (!parsed.success) {
			log?.("remote: dropped a malformed request");
			return;
		}
		const { id, op, args } = parsed.data;
		if (!isRemoteOp(op)) {
			send(conn, { id, result: badRequest(`unknown op \`${op}\``) } satisfies RemoteResponse);
			return;
		}
		inFlight += 1;
		onActivity();
		if ((isStreamOp(op) || op === DEVICE_LOG_OP) && !held(op)) {
			inFlight -= 1;
			endLost(conn, id);
			onActivity();
			return;
		}
		if (isStreamOp(op) || op === DEVICE_LOG_OP) {
			// beside the driver chain: a keyframe request must not wait for a tap, nor a failure's log for a wedged op
			void runBeside(op, args)
				.then((result) => send(conn, { id, result, capabilities: driver.capabilities } satisfies RemoteResponse))
				.finally(() => {
					inFlight -= 1;
					onActivity();
				});
			return;
		}
		if (queued >= maxQueued) {
			inFlight -= 1;
			onActivity();
			const busy = driverError("E_BAD_REQUEST", `driver busy: ${maxQueued} requests already queued, try again`, {
				retryable: true,
				detail: { reason: "queue_full" },
			});
			send(conn, { id, result: { success: false, error: busy } } satisfies RemoteResponse);
			return;
		}
		queued += 1;
		const next = chain.then(async () => {
			// asked when the op is about to run, not when it arrived: the lease may end while it waits its turn
			if (!held(op)) {
				endLost(conn, id);
				return;
			}
			const result = await run(op, args);
			send(conn, { id, result, capabilities: driver.capabilities } satisfies RemoteResponse);
		});
		chain = next.catch(() => undefined);
		void next.finally(() => {
			queued -= 1;
			inFlight -= 1;
			onActivity();
		});
	};

	const drop = () => {
		for (const conn of [...conns]) {
			conns.delete(conn);
			try {
				conn.end();
			} catch {
				// already gone
			}
		}
	};

	return {
		open(conn) {
			conns.add(conn);
			outboxes.set(conn, { queued: new Uint8Array(0) });
			splitters.set(
				conn,
				createLineSplitter({
					maxLineBytes: options.maxLineBytes ?? MAX_LINE_BYTES,
					onOverflow: () => {
						log?.("remote: a request line past the size cap; dropping that client");
						conns.delete(conn);
						try {
							conn.end();
						} catch {
							// already gone
						}
						onActivity();
					},
				})
			);
			onActivity();
			send(conn, ready());
		},
		data(conn, chunk) {
			const splitter = splitters.get(conn);
			if (splitter === undefined || !conns.has(conn)) return;
			for (const line of splitter.push(chunk)) {
				if (!conns.has(conn)) return;
				onLine(conn, line);
			}
		},
		drain: flush,
		close(conn) {
			conns.delete(conn);
			onActivity();
		},
		get size() {
			return conns.size;
		},
		get inFlight() {
			return inFlight;
		},
		drop,
		async stop() {
			drop();
			if (options.stream !== undefined) await runStreamOp(options.stream, "stream.stop", []);
			await Promise.race([chain, Bun.sleep(options.stopWaitMs ?? 5000)]);
			if (options.closeDriver !== false) await driver.close();
		},
	};
}

/**
 * Serve `driver` on a unix socket (see `remote-protocol.ts`): `driverService` per connection. The socket file is
 * replaced if one is there and removed by `stop`.
 */
export async function serveDriver(options: ServeDriverOptions): Promise<RemoteServer> {
	const { socketPath } = options;
	let idleTimer: ReturnType<typeof setTimeout> | undefined;
	let stopped = false;

	const armIdle = () => {
		if (idleTimer !== undefined) clearTimeout(idleTimer);
		idleTimer = undefined;
		const idleMs = options.idleMs ?? 0;
		if (idleMs <= 0 || stopped || service.size > 0 || service.inFlight > 0) return;
		idleTimer = setTimeout(() => {
			idleTimer = undefined;
			if (!stopped && service.size === 0 && service.inFlight === 0) options.onIdle?.();
		}, idleMs);
	};
	const service = driverService(options, () => armIdle());

	const socketDir = ensureSocketDir(socketPath, options.socketScope);
	if (!socketDir.success) throw new Error(socketDir.error);
	try {
		unlinkSync(socketPath);
	} catch {
		// not there
	}
	const listener = listenOwnerOnly(() =>
		Bun.listen({
			unix: socketPath,
			socket: {
				open: (socket) => service.open(socket),
				data: (socket, chunk) => service.data(socket, chunk),
				drain: (socket) => service.drain(socket),
				close: (socket) => service.close(socket),
				error: (socket) => service.close(socket),
			},
		})
	);
	restrictSocket(socketPath);
	armIdle();

	return {
		socketPath,
		drop: () => service.drop(),
		async stop() {
			if (stopped) return;
			stopped = true;
			if (idleTimer !== undefined) clearTimeout(idleTimer);
			listener.stop(true);
			await service.stop();
			try {
				unlinkSync(socketPath);
			} catch {
				// already gone
			}
		},
	};
}

/**
 * Serve `driver` to the one client on the other end of a byte stream: `warden __driver-serve` on its stdin / stdout,
 * reached through `ssh` by `connectRemoteDriver({ transport: stdioTransport(…) })`. Same protocol and `ready`
 * handshake as the socket server; `finished` resolves when the input ends or the client asks for `shutdown`.
 * The caller is another machine, so every request is checked against {@link ARG_POLICY} (`pathRoots`, default
 * {@link defaultPathRoots} of the served device).
 */
export function serveDriverStdio(options: ServeDriverStdioOptions): StdioDriverServer {
	let finish: () => void = () => undefined;
	const finished = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const service = driverService({
		...options,
		pathRoots: options.pathRoots ?? defaultPathRoots(options.driver.id),
		onShutdown: () => {
			options.onShutdown?.();
			finish();
		},
	});
	const conn: Conn = {
		write(data) {
			options.write(data);
			return data.length;
		},
		end: () => finish(),
	};
	service.open(conn);
	void (async () => {
		const reader = options.input.getReader();
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				service.data(conn, value);
			}
		} catch {
			// the pipe broke: the client is gone
		}
		finish();
	})();
	let stopped: Promise<void> | undefined;
	return {
		finished,
		stop() {
			stopped ??= (async () => {
				finish();
				await service.stop();
			})();
			return stopped;
		},
	};
}
