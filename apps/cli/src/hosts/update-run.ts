import { Database } from "bun:sqlite";
import { mkdtempSync, rmdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GOLDEN_LOCK_KEY } from "@delacour/warden-core/golden/ios-golden";
import { isLeaseAlive, type PidAlive, processAlive } from "@delacour/warden-core/liveness";
import { openStore, type Store, wardenHome } from "@delacour/warden-core/store";
import type { Lease } from "@delacour/warden-core/types";
import { err, ok, type Result } from "@delacour/warden-types/result";
import type { CommandContext } from "../context";
import { sanitizeLine } from "../dev-tui/ansi";
import { emit, note, reportError } from "../output";
import { currentBuild } from "../update/build-info";
import { type Fetch, npmRegistry } from "../update/npm-registry";
import { detectSelfInstall, installVersion, newestForChannel, type SelfInstall } from "../update/self-update";
import { appendActivity } from "./activity-log";
import { type AutoUpdater, createAutoUpdater } from "./auto-update";
import { thisMachine } from "./background-service";
import { readEnrollment, validateRelayUrl } from "./enroll-store";
import { isRelayOwner, POLICY_META } from "./policy";
import type { UpdateReason } from "./relay-protocol";
import { runsAsService } from "./service-label";
import {
	currentUpdateRecord,
	policyAutoUpdate,
	readUpdateRecord,
	saveUpdateRecord,
	setUpdateHold,
	setUpdatesOffHere,
	type UpdateRecord,
	updatesOffHere,
} from "./update-record";

/** `warden host uplink` with the updater's outside world: this machine's store, npm and its background service. */

/** What the uplink exits with to be started again: the background service restarts it on any exit but 0. */
export const RESTART_EXIT = 75;

const SCOPE = "host uplink";
const HEALTH_TIMEOUT_MS = 10_000;

const LOOKUP_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;

/** `fetch` that gives up after `ms`, its body included: a stalled registry must not stall the updater. */
export function timedFetch(ms: number): Fetch {
	return (url) => fetch(url, { signal: AbortSignal.timeout(ms) });
}

const buildsGolden = ({ resource }: Lease) => resource.kind === "build" && resource.key === GOLDEN_LOCK_KEY;

/** Whether someone uses this Mac, from its leases and queue. A golden simulator being built counts for `members` too: an install would cut it off. Commands on the uplink itself are the updater's to count. */
export function macInUse(
	store: Pick<Store, "listLeases" | "listQueue">,
	who: "anyone" | "members",
	now: number,
	pidAlive: PidAlive
): boolean {
	const live = store.listLeases().filter((lease) => isLeaseAlive(lease, now, pidAlive));
	if (who === "members") return live.some((lease) => isRelayOwner(lease.owner) || buildsGolden(lease));
	return live.length > 0 || store.listQueue().some((row) => row.pid === undefined || pidAlive(row.pid));
}

/** Only the background service starts warden again after it exits, so an uplink run by hand never replaces itself. */
function installHere(ctx: CommandContext): SelfInstall {
	if (!runsAsService(ctx.env)) return { kind: "unsupported", reason: "install-kind" };
	return detectSelfInstall({ execPath: process.execPath, channel: currentBuild().channel });
}

async function answers(relayUrl: string): Promise<boolean> {
	try {
		const url = `${relayUrl.replace(/^ws/, "http")}/health`;
		return (await fetch(url, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) })).ok;
	} catch {
		return false;
	}
}

export function uplinkUpdater(ctx: CommandContext, o: { relayUrl: string; restart: () => void }): AutoUpdater {
	const store = ctx.store();
	const current = currentBuild().version;
	const deps = {
		exec: ctx.exec,
		fetch: timedFetch(DOWNLOAD_TIMEOUT_MS),
		env: ctx.env,
		execPath: process.execPath,
		platform: process.platform,
		arch: process.arch,
	};
	return createAutoUpdater({
		current,
		install: installHere(ctx),
		now: ctx.now,
		random: Math.random,
		schedule: (fn, ms) => {
			const timer = setTimeout(fn, ms);
			return () => clearTimeout(timer);
		},
		newest: async () => {
			const registry = npmRegistry(ctx.env);
			return registry.success ? newestForChannel(timedFetch(LOOKUP_TIMEOUT_MS), registry.data, current) : registry;
		},
		apply: (install, version) => installVersion(deps, install, version),
		inUse: (who) => macInUse(store, who, ctx.now(), processAlive),
		offHere: () => updatesOffHere(store),
		read: () => readUpdateRecord(store),
		save: (record) => saveUpdateRecord(store, record),
		hold: (until) => setUpdateHold(store, until),
		relayUp: () => answers(o.relayUrl),
		restart: o.restart,
		log: (line) => {
			const text = sanitizeLine(line);
			note(ctx, `${SCOPE}: ${text}`);
			appendActivity(ctx.env, { kind: "uplink", at: ctx.now(), text });
		},
	});
}

/**
 * Open (and so migrate) a copy of the store with this version. One that cannot would crash before the uplink counts its
 * start, over and over, where no rollback reaches it.
 */
function tryMigration(db: Database): void {
	const dir = mkdtempSync(join(tmpdir(), "warden-preflight-"));
	const copy = join(dir, "warden.db");
	try {
		db.query("VACUUM INTO ?").run(copy);
		openStore(copy).close();
	} finally {
		for (const suffix of ["", "-wal", "-shm"]) rmSync(`${copy}${suffix}`, { force: true });
		rmdirSync(dir);
	}
}

/**
 * `warden host uplink --preflight`, hidden: what a new version is asked before it replaces the running one. Can it
 * start here, read this Mac's enrollment and its credential, and migrate its store? The store itself is only read, since
 * opening it as usual migrates it under the running version. It never dials: a second uplink would close the live one.
 */
export function uplinkPreflight(ctx: CommandContext, token: (file: string) => Result<string>): number {
	const checked = ((): Result<void> => {
		let db: Database | undefined;
		try {
			db = new Database(join(wardenHome(ctx.env), "warden.db"), { readonly: true });
			const meta = db.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?");
			const enrollment = readEnrollment({ env: ctx.env, store: () => ({ getMeta: (key) => meta.get(key)?.value }) });
			if (enrollment === undefined) return err(`${thisMachine(ctx.os)} is not enrolled as a runner`);
			const relay = validateRelayUrl(enrollment.relayUrl);
			if (!relay.success) return relay;
			const credential = token(enrollment.tokenFile);
			if (!credential.success) return credential;
			tryMigration(db);
			return ok(undefined);
		} catch (e) {
			return err(e instanceof Error ? e.message : String(e));
		} finally {
			db?.close();
		}
	})();
	if (checked.success) return 0;
	reportError(ctx, SCOPE, `preflight: ${checked.error}`);
	return 1;
}

const REASONS: Record<UpdateReason, string> = {
	"registry-unreachable": "npm did not answer",
	integrity: "the download did not match its checksum",
	preflight: "the new version did not start here",
	install: "the install failed",
	"not-writable": "this user cannot write where warden is installed",
	"install-kind":
		"this warden cannot replace itself: it needs the background service and a global npm or bun install, or the standalone binary",
	"rolled-back": "the new version could not reach the relay, so the previous one was put back",
};

/** One line on where this runner's updates stand, for `host doctor` and `host auto-update`. */
export function describeUpdates(record: UpdateRecord, o: { offHere: boolean; policy: boolean | undefined }): string {
	const why = record.reason === null ? "" : `: ${REASONS[record.reason]}`;
	const latest = record.latest ?? "a newer version";
	if (o.offHere) return "off on this machine (warden host auto-update on)";
	if (record.state === "unsupported") return `cannot update itself${why}; run warden update`;
	if (record.state === "failed") return `the last update failed${why}; see the service log`;
	if (record.state === "installing") return `installing ${latest}`;
	if (record.state === "waiting") {
		if (o.policy === false && !record.asked) return `${latest} is available; automatic updates are off in the web app`;
		return `${latest} is ready and installs when nobody uses this runner`;
	}
	if (o.policy === undefined) return "waiting for the relay to say whether to update";
	const on = o.policy ? "on" : "off in the web app";
	return record.checkedAt === null ? `${on}, not checked yet` : `${on}, up to date`;
}

/** `warden host auto-update [on|off|status]` on the runner. Off here beats the web app. */
export function hostAutoUpdate(ctx: CommandContext, action: string, flags: { json?: true }): number {
	if (action !== "on" && action !== "off" && action !== "status") {
		reportError(ctx, "host auto-update", `${sanitizeLine(action)}: use on, off or status`);
		return 1;
	}
	if (readEnrollment(ctx) === undefined) {
		reportError(
			ctx,
			"host auto-update",
			`${thisMachine(ctx.os)} is not enrolled as a runner: run warden host enroll first`
		);
		return 1;
	}
	const store = ctx.store();
	if (action !== "status") setUpdatesOffHere(store, action === "off");
	const offHere = updatesOffHere(store);
	const policy = policyAutoUpdate(store.getMeta(POLICY_META));
	const record = currentUpdateRecord(store, currentBuild().version);
	const { state, latest, reason, checkedAt } = record;
	emit(
		ctx,
		flags.json === true,
		{
			here: offHere ? "off" : "on",
			webApp: policy ?? null,
			state: offHere ? "off-on-host" : state,
			latest,
			reason: offHere ? null : reason,
			checkedAt,
		},
		describeUpdates(record, { offHere, policy })
	);
	return 0;
}
