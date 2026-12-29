import type { Owner } from "@delacour/warden-core/types";
import { frameUnit } from "@delacour/warden-e2e/driver/android/stream/au-framing";
import { el, fakeDriver, snapshotOf } from "@delacour/warden-e2e/driver/driver.testing";
import type { Driver, DriverResult } from "@delacour/warden-e2e/driver/driver.types";
import type { LiveTouch } from "@delacour/warden-e2e/driver/live-touch";
import type { StreamService } from "@delacour/warden-e2e/driver/remote/remote-server";
import { ok } from "@delacour/warden-types/result";
import type { OpenedStream } from "../stream/open-device";
import type { TestContext } from "../testing";
import type { EmbedDeps } from "./sessions";

export const ME: Owner = { kind: "agent", sessionId: "me", cwd: "/" };
export const OTHER: Owner = { kind: "agent", sessionId: "other", cwd: "/" };

export function leaseFor(
	ctx: TestContext,
	opts: { platform?: "ios" | "android"; id?: string; owner?: Owner; ttlMs?: number; pid?: number } = {}
) {
	return ctx.db.insertLease(
		{
			resource: { kind: "device", platform: opts.platform ?? "ios", id: opts.id ?? "SIM-1", name: "warden-iphone-1" },
			owner: opts.owner ?? ME,
			ttlMs: opts.ttlMs ?? 60_000,
			...(opts.pid === undefined ? {} : { pid: opts.pid }),
		},
		ctx.now()
	);
}

/** An SPS (avc1.640028) and an IDR slice, or a P slice. */
const KEY = new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x28, 0, 0, 0, 1, 0x65, 0x88]);
const DELTA = new Uint8Array([0, 0, 0, 1, 0x41, 0x9a]);
export const keyUnit = () => frameUnit({ data: KEY, flags: 3, ptsMicros: 10n });
export const deltaUnit = () => frameUnit({ data: DELTA, flags: 0, ptsMicros: 20n });

/**
 * One fake device shared by every `EmbedSessions` in a test, as the resident helper is: `stream.start` ends the reader
 * of the stream before it, and `stream.stop` ends whichever runs.
 */
export function fakeDevice(encoder: OpenedStream["encoder"] = "device") {
	const ops: string[] = [];
	const starts: Record<string, unknown>[] = [];
	const touches: string[] = [];
	const readers: Array<{ data(bytes: Uint8Array): void; end(): void }> = [];
	const last = () => readers.at(-1);
	const did = (what: string): DriverResult<void> => {
		touches.push(what);
		return Promise.resolve(ok(undefined));
	};
	const driver: Driver & LiveTouch = Object.assign(
		fakeDriver({
			screens: [snapshotOf([el("button", { id: "go" })], { platform: "ios" })],
			platform: "ios",
			id: "SIM-1",
		}),
		{
			touchDown: (p: { x: number; y: number }) => did(`down ${p.x},${p.y}`),
			touchMove: () => did("move"),
			touchUp: () => did("up"),
			touchCancel: () => did("cancel"),
		}
	);
	const service: StreamService = {
		start: (params) => {
			ops.push("start");
			starts.push(params);
			if (encoder === "device") last()?.end();
			return Promise.resolve(ok({ path: "/tmp/au.sock", width: 390, height: 844 }));
		},
		keyframe: () => {
			ops.push("keyframe");
			return Promise.resolve(ok({}));
		},
		stats: () => Promise.resolve(ok({})),
		stop: () => {
			ops.push("stop");
			return Promise.resolve(ok({ stopped: true }));
		},
	};
	const deps: EmbedDeps = {
		openDriver: async () => ok(driver),
		openStream: async () => ok({ service, encoder, close: async () => void ops.push("close-client") }),
		connectUnits: async (_path, reader) => {
			readers.push(reader);
			return ok({ close: () => void ops.push("close-reader") });
		},
		tickMs: 10,
		idleMs: 5_000,
	};
	return {
		deps,
		ops,
		starts,
		touches,
		driver,
		service,
		readers,
		send: (...units: Uint8Array[]) => {
			for (const unit of units) last()?.data(unit);
		},
		endReader: () => last()?.end(),
		count: (op: string) => ops.filter((o) => o === op).length,
	};
}
