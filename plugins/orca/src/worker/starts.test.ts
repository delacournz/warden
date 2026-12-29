import { beforeEach, describe, expect, test } from "bun:test";
import { ok, type Result } from "@delacour/warden-types/result";
import type { Platform } from "../protocol";
import type { ClaimedDevice, ClaimRun } from "./claim-runner";
import { createStarts, type StartRequest, type Starts } from "./starts";

const A = { id: "a", path: "/w/a" };
const DEVICE: ClaimedDevice = { leaseId: "l_1", deviceId: "UDID-1", name: "warden-iphone-17-1" };

type FakeRun = ClaimRun & {
	request: StartRequest;
	told: string[];
	finish: (result: Result<ClaimedDevice>) => void;
	leave: () => void;
};
let now: number;
let runs: FakeRun[];
let events: string[];
let queued: { position?: number } | undefined;
let readyFails: boolean;
let missing: boolean;
let starts: Starts;

function fakeRun(request: StartRequest): FakeRun {
	const { promise: result, resolve: finish } = Promise.withResolvers<Result<ClaimedDevice>>();
	const { promise: over, resolve: leave } = Promise.withResolvers<void>();
	const told: string[] = [];
	return {
		request,
		told,
		pid: 7,
		result,
		over,
		finish,
		leave,
		keep: () => told.push("keep"),
		drop: () => told.push("drop"),
	};
}
const settle = () => Bun.sleep(1);
const begin = async (platform: Platform = "ios", workspace = A) => {
	starts.start(workspace, platform);
	await settle();
	return runs.at(-1) as FakeRun;
};
const statuses = async (id = "a") => (await starts.of(id)).map(({ platform, status }) => `${platform} ${status.kind}`);

beforeEach(() => {
	now = 1_000;
	runs = [];
	events = [];
	queued = undefined;
	readyFails = false;
	missing = false;
	let labels = 0;
	starts = createStarts({
		now: () => now,
		newLabel: () => `orca-${++labels}`,
		claim: async (request) => {
			if (missing) return { success: false, error: "warden was not found." };
			const run = fakeRun(request);
			runs.push(run);
			return ok(run);
		},
		queuePlace: async () => queued,
		began: async ({ label, pid }) => void events.push(`began ${label} ${pid}`),
		ready: async ({ label }, device) => {
			events.push(`ready ${label} ${device.leaseId}`);
			if (readyFails) throw new Error("disk full");
		},
		undone: async (label) => void events.push(`undone ${label}`),
		show: async (_start, { leaseId }) => void events.push(`show ${leaseId}`),
		onChange: () => {},
		log: () => {},
	});
});

test("a start returns at once, and is written down, kept and shown once warden has it", async () => {
	const run = await begin();
	expect(run.request).toMatchObject({ platform: "ios", label: "orca-1", workspace: A });
	expect(await starts.of("a")).toEqual([{ platform: "ios", status: { kind: "starting", since: 1_000 } }]);
	run.finish(ok(DEVICE));
	await settle();
	expect(events).toEqual(["began orca-1 7", "ready orca-1 l_1", "show l_1"]);
	expect(run.told).toEqual(["keep"]);
	expect(await starts.of("a")).toEqual([]);
});

test("a double click claims once; the other platform and another workspace start on their own", async () => {
	starts.start(A, "ios");
	starts.start(A, "ios");
	await settle();
	starts.start(A, "ios");
	starts.start(A, "android");
	starts.start({ id: "b", path: "/w/b" }, "ios");
	await settle();
	expect(runs.map(({ request }) => `${request.workspace.id} ${request.platform}`)).toEqual([
		"a ios",
		"a android",
		"b ios",
	]);
	expect(await statuses()).toEqual(["ios starting", "android starting"]);
	expect(await statuses("b")).toEqual(["ios starting"]);
});

test("a claim that waits for room says where it is in the queue", async () => {
	await begin();
	queued = { position: 2 };
	expect(await starts.of("a")).toMatchObject([{ status: { kind: "starting", queue: { position: 2 } } }]);
	queued = undefined;
	expect((await starts.of("a"))[0]?.status).toEqual({ kind: "starting", since: 1_000 });
});

describe("cancel", () => {
	test("undoes the claim, and no second one starts before that is done", async () => {
		const run = await begin();
		starts.cancel("a", "ios");
		starts.cancel("a", "ios");
		expect(run.told).toEqual(["drop"]);
		expect(await statuses()).toEqual(["ios cancelling"]);
		starts.start(A, "ios");
		await settle();
		expect(runs).toHaveLength(1);
		run.finish({ success: false, error: "ended" });
		run.leave();
		await settle();
		expect(await starts.of("a")).toEqual([]);
		expect(events).toEqual(["began orca-1 7", "undone orca-1"]);
	});

	test("while booting: the device that still arrives is neither kept nor shown", async () => {
		const run = await begin();
		starts.cancel("a", "ios");
		run.finish(ok(DEVICE));
		await settle();
		expect(await statuses()).toEqual(["ios cancelling"]);
		run.leave();
		await settle();
		expect(run.told).toEqual(["drop"]);
		expect(events).not.toContain("show l_1");
	});

	test("before the claim even runs", async () => {
		starts.start(A, "ios");
		starts.cancel("a", "ios");
		await settle();
		expect(runs[0]?.told).toEqual(["drop"]);
	});
});

describe("a failure", () => {
	test("keeps warden's words until it is dismissed or tried again", async () => {
		const run = await begin("android");
		run.finish({ success: false, error: "no Android AVDs found" });
		await settle();
		expect(await starts.of("a")).toEqual([
			{ platform: "android", status: { kind: "failed", message: "no Android AVDs found" } },
		]);
		expect(run.told).toEqual(["drop"]);
		starts.dismiss("a", "android");
		expect(await starts.of("a")).toEqual([]);
	});

	test("without warden, or when the lease cannot be written down, nothing is left behind", async () => {
		missing = true;
		await begin();
		expect(await starts.of("a")).toMatchObject([{ status: { kind: "failed", message: "warden was not found." } }]);
		missing = false;
		readyFails = true;
		const run = await begin();
		run.finish(ok(DEVICE));
		await settle();
		expect(run.told).toEqual(["drop"]);
		expect(await statuses()).toEqual(["ios failed"]);
	});

	test("a dismiss does not touch a start that runs", async () => {
		await begin();
		starts.dismiss("a", "ios");
		expect(await statuses()).toEqual(["ios starting"]);
	});
});

test("a start its worker did not live to see is reported as undone, unless a new one runs", async () => {
	starts.interrupted({ workspaceId: "a", platform: "ios" });
	expect(await statuses()).toEqual(["ios failed"]);
	await begin("android");
	starts.interrupted({ workspaceId: "a", platform: "android" });
	expect(await statuses()).toEqual(["ios failed", "android starting"]);
});

test("a worker that stops drops every claim", async () => {
	const ios = await begin();
	const android = await begin("android");
	starts.letGo();
	expect([ios.told, android.told]).toEqual([["drop"], ["drop"]]);
});
