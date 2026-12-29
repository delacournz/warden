import { randomBytes } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { type AsyncResult, ok } from "@delacour/warden-types/result";
import { z } from "zod";
import { nodeExec as exec, withDirOf } from "../exec";
import { FRAMES_EVENT, OFFER_EVENT } from "../live-protocol";
import type { JsonValue, OrcaWorker } from "../orca-api";
import {
	CHANGED_EVENT,
	type CloseResult,
	type DeviceInput,
	type OpenInput,
	type OpenResult,
	REQUESTS,
	type Snapshot,
	type StartInput,
	type StartResult,
} from "../protocol";
import { runClaim } from "./claim-runner";
import { readTabInput } from "./device-hub";
import { createDevices, type DevicesDeps, type Workspace } from "./devices";
import { findWarden, type Warden } from "./find-warden";
import { createLeaseReader } from "./lease-reader";
import { childEnv, listLeases, type PidAlive } from "./leases";
import { createOffers } from "./live/offers";
import { handleLive } from "./live/requests";
import { readShape } from "./live/shape";
import { openStream } from "./live/stream-process";
import { createLiveViews } from "./live/views";
import { createOrcaCli, findOrca } from "./orca-cli";
import { portRefused, readRunning } from "./running";
import { parseSavedState } from "./saved-state";
import { claimEnv, hasLiveViews, heartbeat, queuePlace, releaseAndShutDown } from "./warden-commands";

/** While a device is open its lease is checked this often, so a released one leaves the tab within seconds. */
const WATCH_MS = 1_000;
/** With nothing open only the status bar's count depends on it. */
const IDLE_MS = 15_000;
const STATE_KEY = "devices";
const STATUS_ITEM = "devices";

const settingsSchema = z.object({
	wardenPath: z.string().trim().catch(""),
	wardenHome: z.string().trim().catch(""),
	orcaPath: z.string().trim().catch(""),
});
type Settings = z.infer<typeof settingsSchema>;

const snapshotInput = z.object({ workspaceId: z.string().optional() }).catch({});
const deviceInput = z.object({ workspaceId: z.string(), leaseId: z.string() });
const openInput = deviceInput.extend({ unlessHeld: z.boolean().optional() });
const startInput = z.object({ workspaceId: z.string(), platform: z.enum(["ios", "android"]) });
const badInput = {
	success: false,
	error: { code: "unavailable", message: "The panel sent a request this version cannot read. Reload the panel." },
} as const;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

function attempt<T>(run: () => T): T | undefined {
	try {
		return run();
	} catch {
		return undefined;
	}
}
const isFile = (path: string) => attempt(() => statSync(path).isFile()) ?? false;
const realpath = (path: string) => attempt(() => realpathSync(path)) ?? path;
const pidAlive: PidAlive = (pid) => {
	try {
		return process.kill(pid, 0);
	} catch (error) {
		return error instanceof Error && "code" in error && error.code === "EPERM";
	}
};
const readFile = (path: string) => attempt(() => readFileSync(path, "utf8"));

let stop: () => Promise<void> = async () => undefined;

export default async function activate(orca: OrcaWorker): Promise<void> {
	const readSettings = async () => settingsSchema.parse(await orca.settings.get());
	let settings: Settings = await readSettings();
	const env = () => childEnv(process.env, settings.wardenHome);

	const leases = createLeaseReader({
		now: Date.now,
		find: () => findWarden({ env: env(), exec, isFile, readFile, configured: settings.wardenPath }),
		list: (warden) => listLeases({ exec, env: env(), pidAlive }, warden),
	});

	const workspaces: DevicesDeps["workspaces"] = async () => {
		try {
			const listed = await orca.host.call("workspace.list", {});
			return ok(
				listed.workspaces.map(({ id, name, path, hostId }): Workspace => {
					const host = hostId === null || hostId === "local" ? undefined : hostId;
					return { id, name, path, host };
				})
			);
		} catch (error) {
			return { success: false, error: messageOf(error) };
		}
	};

	const sessionIds = async (workspaceId: string) => {
		const { agents } = await orca.host.call("agents.list", { workspaceId });
		return agents.flatMap(({ sessionId }) => (sessionId ? [sessionId] : []));
	};

	/** Runs one of warden's commands with the warden that lists the leases. */
	async function withWarden<T>(
		run: (deps: { exec: typeof exec; env: ReturnType<typeof env> }, warden: Warden) => Promise<T>
	) {
		const warden = await leases.warden();
		return warden.success ? ok(await run({ exec, env: env() }, warden.data)) : warden;
	}
	const flat = async <T>(result: AsyncResult<Awaited<AsyncResult<T>>>): AsyncResult<T> => {
		const outer = await result;
		return outer.success ? outer.data : outer;
	};

	const focusedId = async () => (await orca.host.call("workspace.readContext", {}))?.workspaceId;

	const timers = {
		setTimer: (run: () => void, ms: number): unknown => setTimeout(run, ms),
		clearTimer: (timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>),
	};
	const offers = createOffers({ ...timers, post: (offer) => orca.panels.post(OFFER_EVENT, offer) });

	const devices = createDevices({
		now: Date.now,
		workspaces,
		sessionIds,
		realpath,
		listLeases: leases.read,
		orca: createOrcaCli({
			exec,
			env: childEnv(process.env),
			orca: () => findOrca({ env: process.env, isFile, configured: settings.orcaPath }),
		}),
		readInput: (lease) => readTabInput({ exec, env: process.env }, lease),
		running: (asked) => readRunning({ exec, env: process.env, refused: portRefused }, asked),
		viewing: () => live.viewing(),
		hasLiveViews: async () => {
			const has = await withWarden(hasLiveViews);
			return has.success && has.data;
		},
		offerLive: offers.make,
		startable: process.platform === "darwin" ? ["ios", "android"] : ["android"],
		focusedWorkspace: focusedId,
		newLabel: () => `orca-${randomBytes(4).toString("hex")}`,
		claim: ({ workspace, platform, label }, sessionId) =>
			withWarden(async ({ env: base }, { argv }) =>
				runClaim({
					warden: argv,
					platform,
					label,
					cwd: workspace.path,
					env: claimEnv(withDirOf(base, argv[0]), sessionId),
				})
			),
		queuePlace: async (label) => {
			const place = await withWarden((run, warden) => queuePlace(run, warden, label));
			return place.success ? place.data : undefined;
		},
		pidAlive,
		heartbeat: (leaseId) => flat(withWarden((run, warden) => heartbeat(run, warden, leaseId))),
		release: (leaseId) => flat(withWarden((run, warden) => releaseAndShutDown(run, warden, leaseId))),
		load: async () => parseSavedState(await orca.storage.get(STATE_KEY)),
		save: (state) => orca.storage.set(STATE_KEY, state),
		onChange: () => {
			orca.panels.post(CHANGED_EVENT);
			wake();
		},
		log: orca.log,
	});

	const live = createLiveViews({
		leaseFor: devices.leaseFor,
		warden: leases.warden,
		env,
		openStream,
		readShape: (deviceId) => readShape({ exec, env: process.env }, deviceId),
		onShown: (device) => void guard(devices.viewed(device)),
		post: (panel, post) => orca.panels.post(FRAMES_EVENT, post, { panel }),
		now: Date.now,
		...timers,
	});
	handleLive(orca.panels, live, offers);

	let shown: number | undefined;
	async function showCount(snapshot: Snapshot): Promise<void> {
		const count = snapshot.kind === "ready" ? snapshot.devices.length : 0;
		if (count === shown) return;
		shown = count;
		const text = count === 1 ? "1 device" : `${count} devices`;
		await orca.host.call("statusBar.update", { id: STATUS_ITEM, text, visible: count > 0 });
	}
	async function refreshCount(): Promise<void> {
		await showCount(await devices.snapshot(await focusedId()));
	}

	/** Orca ends a worker on any unhandled rejection, and an ended worker detaches nothing. */
	const guard = (work: Promise<unknown>) => work.catch((error) => orca.log(messageOf(error)));

	let timer: ReturnType<typeof setTimeout> | undefined;
	let stopped = false;
	let turning = false;
	let countedAt = 0;
	async function turn(): Promise<void> {
		turning = true;
		await guard(devices.check());
		if (Date.now() - countedAt >= IDLE_MS) {
			countedAt = Date.now();
			await guard(refreshCount());
		}
		turning = false;
		schedule();
	}
	function schedule(): void {
		clearTimeout(timer);
		if (!stopped && !turning) timer = setTimeout(turn, devices.watching() ? WATCH_MS : IDLE_MS);
	}
	/** A device was just opened or closed: the wait under way may be the wrong one. */
	const wake = schedule;

	orca.panels.handle(REQUESTS.snapshot, async (input): Promise<Snapshot> => {
		const { workspaceId } = snapshotInput.parse(input);
		const focused = await focusedId();
		const snapshot = await devices.snapshot(workspaceId ?? focused);
		if ((workspaceId ?? focused) === focused) await guard(showCount(snapshot));
		return snapshot;
	});
	const handle = <I, T>(name: string, schema: z.ZodType<I>, run: (input: I) => Promise<T>) =>
		orca.panels.handle(name, (input: JsonValue | undefined): Promise<T> | typeof badInput => {
			const parsed = schema.safeParse(input);
			return parsed.success ? run(parsed.data) : badInput;
		});
	handle<OpenInput, OpenResult>(REQUESTS.open, openInput, devices.open);
	handle<DeviceInput, CloseResult>(REQUESTS.close, deviceInput, devices.close);
	handle<DeviceInput, CloseResult>(REQUESTS.stop, deviceInput, devices.stop);
	handle<StartInput, StartResult>(REQUESTS.start, startInput, devices.start);
	handle<StartInput, StartResult>(REQUESTS.cancel, startInput, devices.cancelStart);
	handle<StartInput, StartResult>(REQUESTS.dismiss, startInput, devices.dismissStart);

	orca.events.on("workspace.changed", () => void guard(refreshCount()));
	orca.settings.onDidChange(() => {
		void guard(
			readSettings().then((next) => {
				settings = next;
				leases.reset();
				orca.panels.post(CHANGED_EVENT);
			})
		);
	});

	stop = async () => {
		stopped = true;
		clearTimeout(timer);
		await Promise.all([guard(devices.letGo()), guard(live.stop())]);
	};
	// The first turn also ends what a previous worker left attached.
	void turn();
}

/**
 * Orca stops a worker when the plugin is disabled, reloaded, restarted or removed, and may start no other: a device
 * left attached would outlive its lease. It gets two seconds, so a start is only told to undo itself, and does that in
 * a process of its own. A crashed worker is started again and picks its devices up from storage.
 */
export function deactivate(): Promise<void> {
	return stop();
}
