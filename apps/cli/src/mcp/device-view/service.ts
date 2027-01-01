import { type PidAlive, processAlive } from "@delacour/warden-core/liveness";
import type { Owner } from "@delacour/warden-core/types";
import type {
	FramePictures,
	FramesReply,
	InputReply,
	ListReply,
	OpenReason,
	OpenReply,
	ViewError,
	ViewStart,
} from "@delacour/warden-embed/device-view";
import type { DisplayOrientation } from "@delacour/warden-embed/geometry";
import { type AsyncResult, ok, type Result } from "@delacour/warden-types/result";
import type { UiDevice } from "../../agent-ui/device";
import type { CommandContext } from "../../context";
import { holderOf } from "../../embed/holder";
import { openableDevice } from "../../embed/leases";
import type { EmbedSessions, ViewableLease } from "../../embed/types";
import { type ClaimedLease, createGrants, grantIdOf, type ViewCaller, type ViewGrant } from "./grants";

/** What the views reach the devices through; tests inject every one. */
export type DeviceViewDeps = {
	sessions: EmbedSessions;
	/** the owner this process claimed the lease for, on behalf of a host that names no session (`ProcessClaims`) */
	claimedOwner: (leaseId: string) => Owner | undefined;
	/** one screenshot, for a view that cannot decode video */
	takeStill: (ctx: CommandContext, device: UiDevice) => AsyncResult<Uint8Array>;
	/** which way an iPhone's app in front draws itself: touches go by that, and the video does not show it */
	readDrawn: (ctx: CommandContext, device: UiDevice) => AsyncResult<DisplayOrientation>;
	pidAlive?: PidAlive;
};

export type OpenArgs = {
	token: string;
	/** a random name the view gave itself when it was drawn */
	viewer: string;
	reason: OpenReason;
	stills?: boolean;
};
export type FramesArgs = {
	token: string;
	sessionId: string;
	/** the last seq the view has */
	since: number;
	/** its decoder lost its place */
	needKey?: boolean;
	stills?: boolean;
	/** it shows the phone turned */
	turned?: boolean;
};

/**
 * Device views for MCP hosts. `show` is the model's call and the only one that looks at who is calling; what it hands
 * the view is a token, and the token alone decides what every other call may do. Hosts differ in what they say about a
 * view's caller, some let a model call the view's tools, so neither is ever consulted.
 */
export type DeviceViews = {
	show(caller: ViewCaller, args: { leaseId?: string; udid?: string }): Result<ViewStart, ViewError>;
	list(token: string): Result<ListReply, ViewError>;
	open(args: OpenArgs): AsyncResult<OpenReply, ViewError>;
	frames(args: FramesArgs): AsyncResult<FramesReply, ViewError>;
	input(args: { token: string; sessionId: string; frames: readonly unknown[] }): AsyncResult<InputReply, ViewError>;
	/** the view went away */
	end(args: { token: string; sessionId: string }): AsyncResult<void, ViewError>;
	/** the server is stopping: ends every stream */
	close(): Promise<void>;
};

/** Long poll: a still screen costs one call a second, and the lease's end is seen at once. */
const WAIT_MS = 1_000;
/** Base64 characters of video in one reply; a single bigger unit still goes alone. */
const BATCH_CHARS = 200_000;
/** How old `drawn` may be before a poll reads it again: each look is a screenshot, so an upright view looks less often. */
const DRAWN_MS = { turned: 500, upright: 2_000 };
/** The encoder still runs while a view shows stills: keep it as idle as it gets. */
const STILLS_STREAM = { fps: 1, maxEdge: 160 };

const CLAIM_HINT = "claim one with ui_open and claim: true, or `warden claim ios|android`, then call device_view again";
const PROCESS_HINT =
	"this app names no session, so only a device claimed through this server's own ui_* tools can be shown: release the old one with ui_close and release: true, then ui_open with claim: true";

const refuse = (code: ViewError["code"], message: string, hint?: string) => ({
	success: false as const,
	error: { code, message, ...(hint === undefined ? {} : { hint }) },
});
const expired = () =>
	refuse("VIEW_EXPIRED", "this view can no longer reach its device: ask for device_view again to get a new one");
const noSession = () => refuse("NO_SESSION", "this view has no such stream");

const describe = (device: { name: string; platform: "ios" | "android" }) =>
	`${device.name} (${device.platform === "ios" ? "iOS simulator" : "Android emulator"})`;

type Stream = { grantId: string; device: UiDevice; drawn?: DisplayOrientation; drawnAt?: number };

export function createDeviceViews(ctx: CommandContext, deps: DeviceViewDeps): DeviceViews {
	const { sessions, claimedOwner } = deps;
	const pidAlive = deps.pidAlive ?? processAlive;
	const grants = createGrants({
		env: ctx.env,
		now: ctx.now,
		leaseExists: (leaseId) => ctx.store().getLease(leaseId) !== undefined,
	});
	/** which grant opened each stream of this process */
	const streams = new Map<string, Stream>();

	/** Whom a lease must belong to for `caller` to show it; `elsewhere` = what the server that minted its token claimed. */
	const ownerFor = (caller: ViewCaller, leaseId: string, elsewhere: readonly ClaimedLease[] = []): Owner | undefined =>
		caller.kind === "session"
			? caller.owner
			: (claimedOwner(leaseId) ?? elsewhere.find((claim) => claim.leaseId === leaseId)?.owner);

	/** The living leases this process claimed for callers without a session. */
	const claimedHere = (): ClaimedLease[] =>
		ctx
			.store()
			.listLeases()
			.flatMap(({ id }) => {
				const owner = claimedOwner(id);
				return owner === undefined ? [] : [{ leaseId: id, owner }];
			});

	const devicesOf = (caller: ViewCaller, elsewhere: readonly ClaimedLease[] = []): ViewableLease[] => {
		if (caller.kind === "session") return sessions.list(caller.owner);
		const claimed = [...claimedHere(), ...elsewhere]
			.flatMap(({ owner }) => sessions.list(owner))
			.filter((device) => ownerFor(caller, device.leaseId, elsewhere) !== undefined);
		return [...new Map(claimed.map((device) => [device.leaseId, device])).values()];
	};

	const leaseGrant = (
		caller: ViewCaller,
		leaseId: string,
		elsewhere?: readonly ClaimedLease[]
	): Result<string, ViewError> => {
		const owner = ownerFor(caller, leaseId, elsewhere);
		if (owner === undefined) return refuse("NOT_OWNER", `lease ${leaseId} was not claimed here`, PROCESS_HINT);
		const minted = grants.mint({ scope: "lease", leaseId, caller, owner, mintedAt: ctx.now() });
		return minted.success ? minted : refuse("INTERNAL", `cannot save the view: ${minted.error}`);
	};

	const startOn = (caller: ViewCaller, device: Omit<ViewableLease, "udid">): Result<ViewStart, ViewError> => {
		const token = leaseGrant(caller, device.leaseId);
		if (!token.success) return token;
		const { name, platform } = device;
		return ok({
			kind: "device",
			token: token.data,
			name,
			platform,
			message: `${describe(device)} is in a live view the user can tap and type in, if this app shows views. Keep using the ui_* tools to look at the screen and act on it yourself.`,
		});
	};

	const startList = (caller: ViewCaller, found: number): Result<ViewStart, ViewError> => {
		const minted = grants.mint({
			scope: "list",
			caller,
			...(caller.kind === "process" ? { claimed: claimedHere() } : {}),
			mintedAt: ctx.now(),
		});
		if (!minted.success) return refuse("INTERNAL", `cannot save the view: ${minted.error}`);
		const message =
			found === 0
				? `No device to show: ${caller.kind === "session" ? `this session holds none; ${CLAIM_HINT}` : PROCESS_HINT}.`
				: `${found} devices are leased: the user picks one in the view, or call device_view again with its udid.`;
		return ok({ kind: "list", token: minted.data, message });
	};

	const show: DeviceViews["show"] = (caller, { leaseId, udid }) => {
		if (leaseId !== undefined) {
			const owner = ownerFor(caller, leaseId);
			const device = openableDevice(ctx, leaseId, owner, pidAlive);
			if (!device.success) {
				const hint = caller.kind === "process" ? PROCESS_HINT : CLAIM_HINT;
				return refuse(device.error.code, device.error.message, hint);
			}
			const { platform, name } = device.data;
			return startOn(caller, { leaseId, platform, name: name ?? device.data.udid });
		}
		const devices = devicesOf(caller).filter((device) => udid === undefined || device.udid === udid);
		const [only] = devices;
		if (only !== undefined && devices.length === 1) return startOn(caller, only);
		if (udid !== undefined && only === undefined) {
			const hint = caller.kind === "process" ? PROCESS_HINT : CLAIM_HINT;
			return refuse("NO_LEASE", `no leased device ${udid} to show`, hint);
		}
		return startList(caller, devices.length);
	};

	const list: DeviceViews["list"] = (token) => {
		const grant = grants.resolve(token);
		if (grant === undefined) return expired();
		const elsewhere = grant.scope === "list" ? grant.claimed : [{ leaseId: grant.leaseId, owner: grant.owner }];
		const devices = devicesOf(grant.caller, elsewhere).filter(
			(d) => grant.scope === "list" || d.leaseId === grant.leaseId
		);
		const choices: ListReply["devices"] = [];
		for (const { leaseId, name, platform } of devices) {
			const own = grant.scope === "lease" ? ok(token) : leaseGrant(grant.caller, leaseId, elsewhere);
			if (!own.success) return own;
			choices.push({ token: own.data, name, platform });
		}
		return ok({ devices: choices });
	};

	/**
	 * Whether this view may take the lease's one stream. The user asking always may. Otherwise a view drawn for the
	 * first time yields to whoever opened after its `device_view` call, and one that lost its stream to anyone at all:
	 * no view takes the device from another by itself, whichever process has it.
	 */
	const mayOpen = (grant: Extract<ViewGrant, { scope: "lease" }>, args: OpenArgs, grantId: string): boolean => {
		const holder = holderOf(ctx.env, grant.leaseId);
		if (args.reason === "take" || holder === undefined) return true;
		if (args.reason === "resume") return holder.viewerId === viewerIdOf(grantId, args.viewer);
		return holder.at <= grant.mintedAt || holder.viewerId.startsWith(viewerIdOf(grantId, ""));
	};

	const open: DeviceViews["open"] = async (args) => {
		const grant = grants.resolve(args.token);
		if (grant === undefined) return expired();
		if (grant.scope === "list") return refuse("NOT_OWNER", "this view lists devices: open one of those");
		const { leaseId, owner } = grant;
		const device = openableDevice(ctx, leaseId, owner, pidAlive);
		if (!device.success) {
			// the grant proves there was one
			const gone = device.error.code === "NO_LEASE";
			return refuse(gone ? "LEASE_GONE" : device.error.code, gone ? "the lease has ended" : device.error.message);
		}
		const grantId = grantIdOf(args.token);
		if (!mayOpen(grant, args, grantId)) return ok({ state: "superseded" });
		const viewerId = viewerIdOf(grantId, args.viewer);
		const opened = await sessions.open({ leaseId, viewerId, owner, ...(args.stills ? STILLS_STREAM : {}) });
		if (!opened.success) return refuse(opened.error.code, opened.error.message);
		const { sessionId, name, platform, screen } = opened.data;
		streams.set(sessionId, { grantId, device: device.data });
		return ok({ state: "open", sessionId, name, platform, screen });
	};

	/** The stream `sessionId`, when `token` is the one that opened it. */
	const streamOf = (token: string, sessionId: string): Result<Stream, ViewError> => {
		const stream = streams.get(sessionId);
		if (stream !== undefined && stream.grantId === grantIdOf(token)) return ok(stream);
		return grants.resolve(token) === undefined ? expired() : noSession();
	};

	const stillOf = async (device: UiDevice): AsyncResult<FramesReply, ViewError> => {
		const png = await deps.takeStill(ctx, device);
		if (!png.success) return ok({ state: "failed", message: `cannot take a picture of the screen: ${png.error}` });
		const pictures: FramePictures = {
			kind: "still",
			mime: "image/png",
			data: Buffer.from(png.data).toString("base64"),
		};
		return ok({ state: "live", count: 1, dropped: 0, pictures });
	};

	/**
	 * What the last look said, while a new look runs beside the poll: on an iPhone again and again, as an agent or the
	 * app can turn it at any time. No picture or touch waits for it.
	 */
	const drawnOf = (stream: Stream, turned: boolean): { drawn?: DisplayOrientation } => {
		if (stream.device.platform !== "ios") return {};
		const { drawn, drawnAt } = stream;
		if (drawnAt === undefined || ctx.now() - drawnAt >= (turned ? DRAWN_MS.turned : DRAWN_MS.upright)) {
			// a look still running is not joined by another
			stream.drawnAt = Number.POSITIVE_INFINITY;
			void deps.readDrawn(ctx, stream.device).then((read) => {
				if (read.success) stream.drawn = read.data;
				stream.drawnAt = ctx.now();
			});
		}
		return drawn === undefined ? {} : { drawn };
	};

	/** a still needs the lease check and the heartbeat of a poll, not its units */
	const pollOf = (since: number, stills: boolean) =>
		stills ? { since: Number.MAX_SAFE_INTEGER, waitMs: 0 } : { since, waitMs: WAIT_MS };

	const frames: DeviceViews["frames"] = async ({
		token,
		sessionId,
		since,
		needKey,
		stills = false,
		turned = false,
	}) => {
		const stream = streamOf(token, sessionId);
		if (!stream.success) return stream;
		if (needKey === true) await sessions.keyframe(sessionId);
		const batch = await sessions.frames({ sessionId, ...pollOf(since, stills), batchMs: 0, maxBytes: BATCH_CHARS });
		if (!batch.success || batch.data.state !== "live") streams.delete(sessionId);
		if (!batch.success) return refuse(batch.error.code, batch.error.message);
		if (batch.data.state !== "live") return ok(batch.data);
		if (stills) return stillOf(stream.data.device);
		const { units, dropped } = batch.data;
		const drawn = drawnOf(stream.data, turned);
		return ok({ state: "live", count: units.length, dropped, pictures: { kind: "units", units }, ...drawn });
	};

	const input: DeviceViews["input"] = async ({ token, sessionId, frames: sent }) => {
		const stream = streamOf(token, sessionId);
		if (!stream.success) return stream;
		const applied = await Promise.all(sent.map((frame) => sessions.input({ sessionId, frame: JSON.stringify(frame) })));
		const refused: InputReply["refused"] = [];
		for (const one of applied) {
			if (!one.success) return refuse(one.error.code, one.error.message);
			refused.push(...one.data.refused);
		}
		return ok({ refused });
	};

	return {
		show,
		list,
		open,
		frames,
		input,
		async end({ token, sessionId }) {
			const stream = streamOf(token, sessionId);
			if (!stream.success) return stream;
			streams.delete(sessionId);
			const closed = await sessions.close(sessionId);
			return closed.success ? ok(undefined) : refuse(closed.error.code, closed.error.message);
		},
		close: () => sessions.closeAll(),
	};
}

const viewerIdOf = (grantId: string, viewer: string) => `mcp-${grantId}.${viewer}`;
