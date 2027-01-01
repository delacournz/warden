import type { AsyncResult } from "@delacour/warden-types/result";
import type { DeviceStart, Platform, StartStatus } from "../protocol";
import type { ClaimedDevice, ClaimRun } from "./claim-runner";

export type StartRequest = {
	workspace: { id: string; path: string };
	platform: Platform;
	label: string;
	since: number;
};

export type StartsDeps = {
	now: () => number;
	/** Unique: warden's lease and queue row of a start are found by it. */
	newLabel: () => string;
	claim: (request: StartRequest) => AsyncResult<ClaimRun>;
	/** The start's place in warden's boot queue; undefined when it is not waiting. */
	queuePlace: (label: string) => Promise<{ position?: number } | undefined>;
	/** The claim runs, in process `pid`. */
	began: (start: StartRequest & { pid: number | undefined }) => Promise<void>;
	/** The device is leased. Rejects when that could not be written down; the claim is then undone. */
	ready: (start: StartRequest, device: ClaimedDevice) => Promise<void>;
	/** The claim is over and left nothing it knows of. */
	undone: (label: string) => Promise<void>;
	/** Opens the device that was started. */
	show: (start: StartRequest, device: ClaimedDevice) => Promise<void>;
	onChange: () => void;
	log: (message: string) => void;
};

export type Starts = {
	/** Does nothing while this workspace already starts this platform. */
	start(workspace: StartRequest["workspace"], platform: Platform): void;
	cancel(workspaceId: string, platform: Platform): void;
	/** Puts a failure away. */
	dismiss(workspaceId: string, platform: Platform): void;
	of(workspaceId: string): Promise<DeviceStart[]>;
	/** Labels of the claims that run. */
	labels(): string[];
	/** An earlier worker ended during this start. */
	interrupted(start: { workspaceId: string; platform: Platform }): void;
	/** Undoes every claim, for a worker that is about to stop. */
	letGo(): void;
};

type Entry = { workspaceId: string; platform: Platform } & (
	| { kind: "running"; label: string; since: number; run?: ClaimRun; cancelled: boolean }
	| { kind: "failed"; message: string }
);
type Running = Extract<Entry, { kind: "running" }>;

const INTERRUPTED = "The plugin was restarted during this start, so it was cancelled.";
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Runs `warden claim` for the panel: one per platform and workspace, each either kept or undone. */
export function createStarts(deps: StartsDeps): Starts {
	const entries = new Map<string, Entry>();
	const keyOf = (workspaceId: string, platform: Platform) => `${platform} ${workspaceId}`;

	function put(entry: Entry): void {
		entries.set(keyOf(entry.workspaceId, entry.platform), entry);
		deps.onChange();
	}
	function remove({ workspaceId, platform }: Entry): void {
		entries.delete(keyOf(workspaceId, platform));
		deps.onChange();
	}

	async function run(entry: Running, request: StartRequest): Promise<void> {
		const { workspaceId, platform } = entry;
		const fail = (message: string) => put({ workspaceId, platform, kind: "failed", message });
		const claimed = await deps.claim(request);
		if (!claimed.success) return entry.cancelled ? remove(entry) : fail(claimed.error);
		const claim = claimed.data;
		entry.run = claim;
		if (entry.cancelled) claim.drop();
		await deps.began({ ...request, pid: claim.pid });
		const result = await claim.result;
		if (entry.cancelled) {
			await claim.over;
			remove(entry);
			return deps.undone(request.label);
		}
		if (!result.success) {
			claim.drop();
			fail(result.error);
			await claim.over;
			return deps.undone(request.label);
		}
		// Gone before anything is awaited: from here on it is a device, and a cancel would come too late.
		remove(entry);
		try {
			await deps.ready(request, result.data);
		} catch (error) {
			claim.drop();
			return fail(`The device started, but the plugin could not remember it: ${messageOf(error)}`);
		}
		claim.keep();
		await deps.show(request, result.data);
	}

	const running = () => [...entries.values()].filter((entry): entry is Running => entry.kind === "running");

	async function statusOf(entry: Entry): Promise<StartStatus> {
		if (entry.kind === "failed") return { kind: "failed", message: entry.message };
		if (entry.cancelled) return { kind: "cancelling" };
		const queue = await deps.queuePlace(entry.label);
		return { kind: "starting", since: entry.since, ...(queue ? { queue } : {}) };
	}

	return {
		start(workspace, platform) {
			if (entries.get(keyOf(workspace.id, platform))?.kind === "running") return;
			const request: StartRequest = { workspace, platform, label: deps.newLabel(), since: deps.now() };
			const { label, since } = request;
			const entry: Running = { workspaceId: workspace.id, platform, kind: "running", label, since, cancelled: false };
			put(entry);
			run(entry, request).catch((error) => {
				entry.run?.drop();
				deps.log(`starting ${platform} failed: ${messageOf(error)}`);
				if (entries.get(keyOf(workspace.id, platform)) === entry) {
					put({ workspaceId: workspace.id, platform, kind: "failed", message: messageOf(error) });
				}
			});
		},
		cancel(workspaceId, platform) {
			const entry = entries.get(keyOf(workspaceId, platform));
			if (entry?.kind !== "running" || entry.cancelled) return;
			entry.cancelled = true;
			entry.run?.drop();
			deps.onChange();
		},
		dismiss(workspaceId, platform) {
			const entry = entries.get(keyOf(workspaceId, platform));
			if (entry?.kind === "failed") remove(entry);
		},
		of: (workspaceId) =>
			Promise.all(
				[...entries.values()]
					.filter((entry) => entry.workspaceId === workspaceId)
					.map(async (entry) => ({ platform: entry.platform, status: await statusOf(entry) }))
			),
		labels: () => running().map((entry) => entry.label),
		interrupted({ workspaceId, platform }) {
			if (entries.get(keyOf(workspaceId, platform))?.kind === "running") return;
			put({ workspaceId, platform, kind: "failed", message: INTERRUPTED });
		},
		letGo() {
			for (const entry of running()) {
				entry.cancelled = true;
				entry.run?.drop();
			}
		},
	};
}
