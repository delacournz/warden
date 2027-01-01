import { isLeaseAlive, processAlive } from "@delacour/warden-core/liveness";
import { describeOwner, type Lease, resourceKey, sameOwner } from "@delacour/warden-core/types";
import { resolveOwner } from "../claim-flags";
import { defineCommand } from "../command";
import type { CommandContext } from "../context";
import type { ReleasedLeaseJson, ReleaseJson } from "../contracts/release.schema";
import { SCHEMA_VERSIONS } from "../contracts/versions";
import { releaseDevices } from "../device-lease";
import { type ShutdownOutcome, shutdownReleasedDevices } from "../device-shutdown";
import {
	isEmptySelector,
	NOTHING_SELECTED,
	type Selection,
	type SelectOptionValues,
	selectLeases,
	selectorFrom,
	withSelectOptions,
} from "../lease-select";
import { emit, note, plural, reportError, warn } from "../output";
import { releaseAfter } from "../perf/release-after";
import { quarantineLeases } from "../quarantine";
import { withSpinner } from "../spinner-context";
import { describeResource } from "./ls";

type ReleaseOpts = SelectOptionValues & { all?: true; shutdown?: boolean; bad?: true | string; json?: true };

/** `--bad`: quarantine the released warden devices; a foreign one is only released (a note says so). */
function quarantineBad(ctx: CommandContext, leases: Lease[], bad: ReleaseOpts["bad"]) {
	if (bad === undefined) return { quarantined: [], notes: [] };
	const done = quarantineLeases(ctx.store(), leases, typeof bad === "string" ? bad : undefined, ctx.now());
	const notes = done.foreign.map((d) => `${d.name} (${d.id}) is not a warden device — released, not quarantined`);
	return { quarantined: done.quarantined, notes };
}

type Picked = { kind: "ids"; ids: string[] } | { kind: "exit"; code: number };

/**
 * `warden release` with no selector: in a terminal, offer every lease in a menu (the caller's own start
 * listed first and ticked); otherwise — or for `--json`, or with nothing leased — it stays the usage error.
 */
async function pickLeases(ctx: CommandContext, opts: ReleaseOpts): Promise<Picked> {
	const { ui } = ctx;
	const all = ctx.store().listLeases();
	if (!ui.interactive || opts.json || all.length === 0) {
		reportError(ctx, "release", NOTHING_SELECTED);
		return { kind: "exit", code: 1 };
	}
	const me = resolveOwner(ctx);
	const mineFirst = [...all].sort((a, b) => Number(sameOwner(b.owner, me)) - Number(sameOwner(a.owner, me)));
	const answer = await ui.multiselect(
		"Release which leases?",
		mineFirst.map((l) => ({
			value: l.id,
			label: `${describeResource(l.resource)}${l.label ? ` [${l.label}]` : ""}`,
			hint: `${describeOwner(l.owner)} · ${l.id}`,
			selected: sameOwner(l.owner, me),
		}))
	);
	if (answer === undefined) {
		ui.cancelled("Aborted.");
		return { kind: "exit", code: 1 };
	}
	if (answer.length === 0) {
		note(ctx, "nothing selected");
		return { kind: "exit", code: 0 };
	}
	return { kind: "ids", ids: answer };
}

const ALL_ALONE =
	"--all releases every lease on this machine, whoever holds it: drop the lease ids, --udid, --mine, --label and --session";

type Chosen = { kind: "leases"; selection: Selection } | { kind: "exit"; code: number };

/** The leases to release: every one here with `--all` (said on stderr first), else what the selector or the menu picks. */
async function chooseLeases(ctx: CommandContext, ids: string[], opts: ReleaseOpts): Promise<Chosen> {
	const selector = selectorFrom(ids, opts);
	if (opts.all) {
		if (!isEmptySelector(selector) || selector.label !== undefined) {
			reportError(ctx, "release", ALL_ALONE);
			return { kind: "exit", code: 1 };
		}
		const leases = ctx.store().listLeases();
		if (leases.length > 0) {
			warn(ctx, `releasing every lease on this machine, whoever holds it (${plural(leases.length, "lease")})`);
		}
		return { kind: "leases", selection: { leases, unknown: [] } };
	}
	const picked = isEmptySelector(selector) ? await pickLeases(ctx, opts) : { kind: "ids" as const, ids };
	if (picked.kind === "exit") return picked;
	return { kind: "leases", selection: selectLeases(ctx, { ...selector, ids: picked.ids }) };
}

/** What `--all` says about each lease it takes: read before the release, while the lease still has a state. */
function describeTaken(ctx: CommandContext, leases: readonly Lease[]): { json: ReleasedLeaseJson[]; lines: string[] } {
	const now = ctx.now();
	const json = leases.map(
		(l): ReleasedLeaseJson => ({
			leaseId: l.id,
			resource: resourceKey(l.resource),
			owner: describeOwner(l.owner),
			state: isLeaseAlive(l, now, processAlive) ? "alive" : "stale",
			...(l.label !== undefined ? { label: l.label } : {}),
		})
	);
	const lines = leases.map(
		(l, i) =>
			`  ${l.id}  ${describeResource(l.resource)}${l.label ? ` [${l.label}]` : ""}, held by ${describeOwner(l.owner)} (${json[i]?.state})`
	);
	return { json, lines };
}

/** Stop the hosted devices (warden cloud) and release the host leases (warden hosts) behind `leases`. */
async function releaseElsewhere(ctx: CommandContext, leases: readonly Lease[], shutdown: boolean) {
	const remote = leases.some((l) => l.resource.kind === "remote-device")
		? await (await import("../remote/claim")).stopRemoteLeases(ctx, leases)
		: { stopped: [], notes: [], stopReasons: {} };
	const host = leases.some((l) => l.resource.kind === "host-device")
		? await (await import("../hosts/claim")).releaseHostLeases(ctx, leases, { shutdown })
		: { released: [], notes: [], failed: [], shutdown: [], deleted: [], hostNotes: [] };
	return { remote, host };
}

/**
 * Release the selected leases; with `--shutdown`, first shut down the devices warden may shut down and stop every
 * released device's `warden-simd`. Without it the helper stays resident for the next run (idle timeout reaps it).
 * A host's device is shut down there unless `--no-shutdown`, as closing its `warden view` does: nobody at this machine
 * sees it left running. The host decides which it may shut down.
 */
async function release(ctx: CommandContext, ids: string[], opts: ReleaseOpts): Promise<number> {
	const { color } = ctx.ui;
	const chosen = await chooseLeases(ctx, ids, opts);
	if (chosen.kind === "exit") return chosen.code;
	const { leases, unknown } = chosen.selection;
	const taken = opts.all ? describeTaken(ctx, leases) : undefined;
	const devices = leases.filter((l) => l.resource.kind === "device");
	// quarantine before the shutdown: an ephemeral sim is deleted once shut down, a bad one must be kept
	const bad = quarantineBad(ctx, leases, opts.bad);
	const { shutdown, notes, deleted }: ShutdownOutcome =
		opts.shutdown && devices.length > 0
			? await withSpinner(ctx, `shutting down ${devices.length} device(s)…`, async (sctx, spinner) => {
					const outcome = await shutdownReleasedDevices(sctx, leases, resolveOwner(ctx));
					spinner.succeed(
						outcome.shutdown.length > 0 ? `shut down ${outcome.shutdown.join(" ")}` : "nothing to shut down"
					);
					return outcome;
				})
			: { shutdown: [], notes: [], kept: [], deleted: [] };
	const { remote, host } = await releaseElsewhere(ctx, leases, opts.shutdown !== false);
	notes.push(...remote.notes, ...host.notes, ...host.hostNotes.map((n) => `on the host: ${n}`));
	await releaseDevices(
		ctx,
		leases.map((l) => l.id),
		{ after: releaseAfter(ctx, { helper: opts.shutdown === true }) }
	);

	for (const u of unknown) reportError(ctx, "release", `no lease for ${u}`);
	const title = { scope: "release", detail: plural(leases.length, "lease") };
	const text = [
		leases.length === 0
			? color.yellow("nothing released")
			: color.green(`released ${leases.map((l) => l.id).join(" ")}`),
		...(taken?.lines ?? []),
		...(shutdown.length > 0 ? [color.green(`shut down ${shutdown.join(" ")}`)] : []),
		...(remote.stopped.length > 0 ? [color.green(`stopped remote ${remote.stopped.join(" ")}`)] : []),
		...(host.released.length > 0 ? [color.green(`released on the host ${host.released.join(" ")}`)] : []),
		...(host.shutdown.length > 0 ? [color.green(`shut down on the host ${host.shutdown.join(" ")}`)] : []),
		...(deleted.length > 0
			? [color.green(`deleted ${deleted.join(" ")} (ephemeral; the next claim clones fresh)`)]
			: []),
		...(bad.quarantined.length > 0
			? [color.yellow(`quarantined ${bad.quarantined.join(" ")} (clear with: warden sim unquarantine <udid>)`)]
			: []),
		...[...notes, ...bad.notes].map((n) => color.yellow(n)),
	].join("\n");
	const doc: ReleaseJson = {
		schemaVersion: SCHEMA_VERSIONS["warden.release"],
		released: leases.map((l) => l.id),
		shutdown: [...shutdown, ...host.shutdown],
		remoteStopped: remote.stopped,
		remoteStopReasons: remote.stopReasons,
		hostReleased: host.released,
		deleted,
		quarantined: bad.quarantined,
		unknown,
		notes: [...notes, ...bad.notes],
		...(taken ? { all: true, leases: taken.json } : {}),
	};
	emit(ctx, opts.json === true, doc, text, title);
	return unknown.length > 0 ? 1 : 0;
}

export const releaseCommand = defineCommand({
	name: "release",
	group: "Lease",
	summary: "release leases (optionally shut down devices warden created)",
	register: (cmd, ctx, done) => {
		withSelectOptions(cmd.argument("[leaseIds...]", "lease ids to release"))
			.option(
				"--all",
				"release every lease on this machine, whoever holds it (only where nobody else is working, e.g. a runner at boot)"
			)
			.option(
				"--shutdown",
				"also shut down devices warden created (or the lease owner booted); the default for a host's device"
			)
			.option("--no-shutdown", "leave a host's device running for a quick re-claim")
			.option("--bad [reason]", "also quarantine the released devices (warden devices only) so claims skip them")
			.option("--json", "machine-readable output")
			.action(async (ids, opts) => done(await release(ctx, ids, opts)));
	},
});
