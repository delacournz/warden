import { DEFAULT_TTL_MS } from "@delacour/warden-core/config.defaults";
import { formatDuration, parseDuration } from "@delacour/warden-core/duration";
import { isLeaseAlive, processAlive } from "@delacour/warden-core/liveness";
import { detectOwner, inPlaceShellOwner, type OwnerContext, readGitInfo } from "@delacour/warden-core/owner";
import {
	describeOwnerFor,
	describeViewed,
	locationOfViewed,
	ownerViewOf,
	type ViewedLease,
	viewLease,
} from "@delacour/warden-core/owner-view";
import {
	claimPorts,
	DEFAULT_PORT_SPAN,
	isPortFree,
	listPortLeases,
	type PortReleaseSelector,
	parsePortSpec,
	releasePorts,
} from "@delacour/warden-core/ports";
import { processStartedAt } from "@delacour/warden-core/process-start";
import type { Lease, Owner } from "@delacour/warden-core/types";
import type { Result } from "@delacour/warden-types/result";
import { err, ok } from "@delacour/warden-types/result";
import { defineCommand } from "../command";
import type { CommandContext } from "../context";
import { isTunnelPort } from "../hosts/keys";
import { emit, plural, reportError, table, warn } from "../output";

const DEFAULT_FROM = 8091;

/** The caller: agent session (WARDEN_SESSION_ID / CLAUDE_* env), CI, or the invoking shell. */
function callerOwner(ctx: CommandContext): Owner {
	const input: OwnerContext = { env: ctx.env, pid: process.pid, ppid: process.ppid, cwd: ctx.cwd };
	const git = readGitInfo(ctx.cwd, { cache: ctx.git });
	if (git) input.git = git;
	return inPlaceShellOwner(detectOwner(input), input, {
		leasesOf: (o) => ctx.store().listLeasesByOwner(o),
		startedAt: (pid) => processStartedAt(pid, ctx.now()),
	});
}

function portOf(lease: Lease): number | undefined {
	return lease.resource.kind === "port" ? lease.resource.port : undefined;
}

function parseCount(raw: string | undefined, name: string, fallback: number): Result<number> {
	if (raw === undefined) return ok(fallback);
	const n = Number(raw);
	return Number.isInteger(n) && n >= 1 ? ok(n) : err(`invalid --${name} "${raw}" (must be an integer ≥ 1)`);
}

function fail(ctx: CommandContext, sub: string, message: string): number {
	reportError(ctx, `port ${sub}`, message);
	return 1;
}

type PortClaimOpts = { from?: string; span?: string; count?: string; ttl?: string; label?: string; json?: true };

type PortClaim = { from: number; span: number; count: number; ttlMs: number; label?: string };

function parsePortClaim(opts: PortClaimOpts): Result<PortClaim> {
	const from = opts.from ?? String(DEFAULT_FROM);
	const range = parsePortSpec(opts.span === undefined ? from : `${from}:${opts.span}`);
	if (!range.success) return range;
	const count = parseCount(opts.count, "count", 1);
	if (!count.success) return count;
	const ttl = opts.ttl === undefined ? ok(DEFAULT_TTL_MS) : parseDuration(opts.ttl);
	if (!ttl.success) return ttl;
	const flags: PortClaim = { ...range.data, count: count.data, ttlMs: ttl.data };
	if (opts.label !== undefined) flags.label = opts.label;
	return ok(flags);
}

/** Lease free ports; stdout = one port per line (script-friendly: `PORT=$(warden port claim)`). */
async function claim(ctx: CommandContext, opts: PortClaimOpts): Promise<number> {
	const flags = parsePortClaim(opts);
	if (!flags.success) return fail(ctx, "claim", flags.error);
	const owner = callerOwner(ctx);
	const res = await claimPorts(
		ctx.store(),
		{
			owner,
			from: flags.data.from,
			span: flags.data.span,
			count: flags.data.count,
			ttlMs: flags.data.ttlMs,
			...(flags.data.label !== undefined ? { label: flags.data.label } : {}),
			...(owner.kind === "user" ? { pid: owner.pid } : {}),
		},
		// a served caller's port is the far end of a `-R`: only a port its grant may listen on is ever free for it
		{
			now: ctx.now,
			pidAlive: processAlive,
			isPortFree: async (port) => (owner.kind !== "host" || isTunnelPort(port)) && (await isPortFree(port)),
		}
	);
	if (!res.success) return fail(ctx, "claim", res.error);
	emit(ctx, opts.json === true, res.data, res.data.map((l) => String(portOf(l))).join("\n"));
	return 0;
}

type PortReleaseOpts = { lease?: string[]; mine?: true; force?: true; json?: true };

function releaseSelector(ports: string[], opts: PortReleaseOpts, owner: () => Owner): Result<PortReleaseSelector> {
	const leaseIds = opts.lease ?? [];
	const modes = [ports.length > 0, leaseIds.length > 0, opts.mine === true].filter(Boolean).length;
	if (modes !== 1) return err("give exactly one of <port…>, --lease <id…>, --mine");
	if (opts.mine) return ok({ by: "owner", owner: owner() });
	if (leaseIds.length > 0) return ok({ by: "lease", ids: leaseIds });
	const bad = ports.find((p) => {
		const n = Number(p);
		return !Number.isInteger(n) || n < 1 || n > 65_535;
	});
	if (bad !== undefined) return err(`invalid port "${bad}"`);
	return ok({ by: "port", ports: ports.map(Number) });
}

async function release(ctx: CommandContext, ports: string[], opts: PortReleaseOpts): Promise<number> {
	const { color } = ctx.ui;
	let owner: Owner | undefined;
	const me = () => {
		owner ??= callerOwner(ctx);
		return owner;
	};
	const selector = releaseSelector(ports, opts, me);
	if (!selector.success) return fail(ctx, "release", selector.error);
	const res = releasePorts(ctx.store(), selector.data, opts.force ? {} : { onlyOwner: me() });
	const lines = res.released.map((l) => color.green(`released ${portOf(l)} (${l.id})`));
	const view = ownerViewOf(ctx.env, ctx.store());
	const shown = { ...res, denied: res.denied.map((l) => viewLease(l, view)) };
	emit(ctx, opts.json === true, shown, lines.length > 0 ? lines.join("\n") : color.dim("nothing released"));
	for (const l of res.denied) {
		warn(
			ctx,
			`port ${portOf(l)} is leased by ${describeOwnerFor(l.owner, ownerViewOf(ctx.env, ctx.store()))} — use --force to release it`
		);
	}
	for (const m of res.missing) reportError(ctx, "port release", `no port lease for ${m}`);
	return res.denied.length > 0 || res.missing.length > 0 ? 1 : 0;
}

function lsRow(ctx: CommandContext, lease: Lease, shown: ViewedLease, now: number): string[] {
	const { color } = ctx.ui;
	const alive = isLeaseAlive(lease, now, processAlive);
	return [
		color.bold(String(portOf(lease))),
		alive ? color.green("alive") : color.yellow("stale"),
		describeViewed(shown.owner),
		locationOfViewed(shown.owner) ?? "",
		lease.label ?? "",
		formatDuration(now - lease.acquiredAt),
		`${formatDuration(now - lease.heartbeatAt)} ago`,
		color.dim(lease.id),
	];
}

function ls(ctx: CommandContext, json: boolean): number {
	const { color } = ctx.ui;
	const view = ownerViewOf(ctx.env, ctx.store());
	const stored = listPortLeases(ctx.store());
	const leases = stored.map((l) => viewLease(l, view));
	const now = ctx.now();
	const text =
		leases.length === 0
			? color.dim("no port leases")
			: table(
					ctx,
					["PORT", "STATE", "OWNER", "WHERE", "LABEL", "AGE", "HEARTBEAT", "LEASE"],
					stored.map((l) => lsRow(ctx, l, viewLease(l, view), now)),
					{ column: 3, keep: "end", min: 16 }
				);
	emit(ctx, json, leases, text, { scope: "port ls", detail: plural(leases.length, "port lease") });
	return 0;
}

export const portCommand = defineCommand({
	name: "port",
	group: "Lease",
	summary: "lease TCP ports from a range (bind-probed, never handed out twice)",
	register: (cmd, ctx, done) => {
		cmd
			.command("claim")
			.description("lease free port(s) from FROM..FROM+SPAN-1 (inclusive); prints one port per line")
			.option("--from <port>", `first port of the range (default ${DEFAULT_FROM})`)
			.option("--span <n>", `range size (default ${DEFAULT_PORT_SPAN})`)
			.option("--count <n>", "how many ports (default 1)")
			.option("--ttl <duration>", "lease TTL without heartbeat (default 30m)")
			.option("--label <label>", "label shown in `warden port ls`")
			.option("--json", "machine-readable output")
			.action(async (opts) => done(await claim(ctx, opts)));
		cmd
			.command("release")
			.description("release port leases: <port…> | --lease <id…> | --mine (own leases only unless --force)")
			.argument("[ports...]", "ports to release")
			.option("--lease <id...>", "release these lease ids")
			.option("--mine", "release all of your port leases")
			.option("--force", "release leases held by someone else")
			.option("--json", "machine-readable output")
			.action(async (ports, opts) => done(await release(ctx, ports, opts)));
		cmd
			.command("ls")
			.description("list port leases")
			.option("--json", "machine-readable output")
			.action((opts) => done(ls(ctx, opts.json === true)));
	},
});
