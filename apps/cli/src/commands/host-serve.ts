import { appendFileSync } from "node:fs";
import { getGrant, HOST_OWNER_ENV, hostOwnerEnv, parseHostOwner } from "@delacour/warden-core/hosts/registry";
import { type HostOwner, sameOwner } from "@delacour/warden-core/types";
import { ok, type Result } from "@delacour/warden-types/result";
import { CAPACITY_ADMISSION_ENABLED } from "../capacity-switch";
import { defineCommand } from "../command";
import type { CommandContext } from "../context";
import { appendActivity, servedCommand } from "../hosts/activity-log";
import { checkHostCommand, clampTtl, type HostCommand, redactArgv, remoteTtlMaxMs } from "../hosts/allowlist";
import { SERVE_LOG_ENV, serveLogLine } from "../hosts/attach-log";
import { readHostEnv, withHostEnv } from "../hosts/host-env";
import { reportError } from "../output";
import { selfCommand } from "../self-command";

/** Runs the allowed warden argv with stdio inherited; resolves its exit code. */
export type HostServeSpawn = (argv: readonly string[], env: Record<string, string | undefined>) => Promise<number>;

export type HostServeDeps = { spawn?: HostServeSpawn; self?: readonly string[] };

const SCOPE = "__host-serve";
const EXIT_REFUSED = 2;
/** a host lease outlives a lost laptop by at most this long (renewed every 30 s) */
const DEFAULT_REMOTE_TTL = "90s";

/** Env names that pick an owner (`detectOwner`): never passed on, so only the grant decides who runs. */
const OWNER_ENV = [
	"WARDEN_SESSION_ID",
	"CLAUDE_CODE_SESSION_ID",
	"CLAUDE_SESSION_ID",
	"CI",
	"GITHUB_ACTIONS",
	"SSH_ORIGINAL_COMMAND",
];

/**
 * Env every channel the relay uplink opens runs with, whatever the host's own `WARDEN_CAPACITY` says: capacity limits
 * on for relay callers, or off while {@link CAPACITY_ADMISSION_ENABLED} is off (now). `__host-serve --relay-owner`
 * applies it itself; the uplink may set it too.
 */
export const RELAY_CHANNEL_ENV = { WARDEN_CAPACITY: CAPACITY_ADMISSION_ENABLED ? "on" : "off" } as const;

/** `env` with {@link RELAY_CHANNEL_ENV} laid over it. */
export function relayChannelEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
	return { ...env, ...RELAY_CHANNEL_ENV };
}

const bunSpawn: HostServeSpawn = async (argv, env) => {
	const proc = Bun.spawn([...argv], { stdin: "inherit", stdout: "inherit", stderr: "inherit", env });
	return await proc.exited;
};

/** Lease ids among `words` that exist and belong to someone other than `owner`. */
function foreignLeaseIds(
	ctx: CommandContext,
	words: readonly string[],
	owner: Parameters<typeof sameOwner>[0]
): string[] {
	const store = ctx.store();
	return words.filter((w) => {
		if (w.startsWith("-")) return false;
		const lease = store.getLease(w);
		return lease !== undefined && !sameOwner(lease.owner, owner);
	});
}

/** `perf` subcommands that read a session, not a device: they need no lease */
const PERF_SESSION_READS = new Set(["report", "query", "diff", "ls", "tools"]);

/** Every value `argv` gives `--lease`, in order (`--lease <id>` and `--lease=<id>`). */
function leaseFlags(argv: readonly string[]): (string | undefined)[] {
	return argv.flatMap((w, i) => {
		if (w === "--lease") return [argv[i + 1]];
		return w.startsWith("--lease=") ? [w.slice("--lease=".length)] : [];
	});
}

/**
 * Why `perf …` is refused: a device-bound subcommand must name the caller's own `--lease`, once. perf keeps the last
 * of a repeated `--lease`, so a second one would act on a device this check never saw.
 */
function perfRefusal(ctx: CommandContext, argv: readonly string[], owner: Parameters<typeof sameOwner>[0]) {
	if (PERF_SESSION_READS.has(argv[1] ?? "")) return undefined;
	const given = leaseFlags(argv);
	if (given.length > 1) return `refused: \`perf ${argv[1]}\` takes --lease more than once over warden host`;
	const [id] = given;
	if (id === undefined) return `refused: \`perf ${argv[1]}\` needs --lease <your lease id> over warden host`;
	const lease = ctx.store().getLease(id);
	if (lease === undefined || !sameOwner(lease.owner, owner)) return `refused: ${id} is not your lease on this host`;
	return undefined;
}

/** The session ids a served command reads (perf report / query / diff, `__host-send --perf`). */
function sessionIds(cmd: HostCommand): string[] {
	switch (cmd.path) {
		case "perf report":
		case "perf query":
			return cmd.positionals.slice(0, 1);
		case "perf diff":
			return cmd.positionals.slice(0, 2);
		case "__host-send":
			return cmd.values["--perf"] === undefined ? [] : [cmd.values["--perf"]];
		default:
			return [];
	}
}

/**
 * Why a perf session read is refused: a session is the caller's when they opened it (its recorded owner is the
 * same machine id, user and org), so another owner's session, or one opened on the host itself, is never read.
 * `perf ls` lists devices only. `perf/session.ts` (zod) is loaded only for these reads, never on a heartbeat.
 */
async function perfSessionRefusal(
	cmd: HostCommand,
	ctx: CommandContext,
	owner: HostOwner
): Promise<string | undefined> {
	if (cmd.path === "perf ls" && !cmd.argv.includes("--devices")) {
		return "refused: `perf ls` lists sessions of every owner; over warden host use `perf ls --devices`";
	}
	const ids = sessionIds(cmd);
	if (ids.length === 0) return undefined;
	const { sessionOwnedBy } = await import("../perf/session");
	const foreign = ids.find((id) => !sessionOwnedBy(ctx, id, owner));
	return foreign === undefined ? undefined : `refused: perf session ${foreign} is not one you started on this host`;
}

/** Why the lease ids `argv` names are refused for `owner`: someone else's lease (release, heartbeat, perf). */
function leaseRefusal(
	ctx: CommandContext,
	name: string,
	argv: readonly string[],
	owner: Parameters<typeof sameOwner>[0]
): string | undefined {
	if (name === "perf") return perfRefusal(ctx, argv, owner);
	if (name !== "release" && name !== "heartbeat") return undefined;
	const foreign = foreignLeaseIds(ctx, argv.slice(1), owner);
	return foreign.length > 0 ? `refused: ${foreign.join(" ")} is held by another owner on this host` : undefined;
}

type ServeOpts = { key?: string; relayOwner?: string };

/**
 * Who the command runs as: the grant of the ssh key (`--key`, written into authorized_keys by `host grant`), or the
 * owner warden-api vouched for on a relayed channel (`--relay-owner`, passed only by `host serve --uplink`).
 */
type Refused = { message: string; exit: number };

const refuse = (message: string, exit: number): Result<HostOwner, Refused> => ({
	success: false,
	error: { message, exit },
});

function callerOwner(ctx: CommandContext, opts: ServeOpts): Result<HostOwner, Refused> {
	if (opts.relayOwner !== undefined) {
		const owner = opts.key === undefined ? parseHostOwner(opts.relayOwner) : undefined;
		return owner ? ok(owner) : refuse("--relay-owner: not a {machineId, user, org?} owner", 1);
	}
	if (opts.key === undefined) return refuse("--key is required", 1);
	const grant = getGrant(ctx.store(), opts.key);
	if (grant === undefined) {
		return refuse(`key ${opts.key} is not granted on this host (warden host grant)`, EXIT_REFUSED);
	}
	return ok({ kind: "host", machineId: grant.machineId, user: grant.user });
}

/**
 * One entry in the file `warden host logs` reads, and one line in `host attach`'s live log when this session came
 * through it (best effort: never fails the call). A served heartbeat, every 30 s per lease, stays out of the first.
 */
function logServe(ctx: CommandContext, owner: HostOwner, argv: readonly string[], refused?: string): void {
	if (refused !== undefined || argv[0] !== "heartbeat") {
		appendActivity(ctx.env, servedCommand(ctx.now(), owner, argv, refused));
	}
	const path = ctx.env[SERVE_LOG_ENV];
	if (path === undefined || path === "") return;
	const entry = {
		at: ctx.now(),
		machineId: owner.machineId,
		user: owner.user,
		argv: redactArgv(argv),
		...(refused ? { refused } : {}),
	};
	try {
		appendFileSync(path, `${serveLogLine(entry)}\n`);
	} catch {}
}

async function serve(ctx: CommandContext, deps: HostServeDeps, opts: ServeOpts): Promise<number> {
	const who = callerOwner(ctx, opts);
	const words = (ctx.env.SSH_ORIGINAL_COMMAND ?? "").split(/\s+/).filter((w) => w !== "");
	const asked = /(^|\/)warden$/.test(words[0] ?? "") ? words.slice(1) : words;
	if (!who.success) {
		appendActivity(ctx.env, servedCommand(ctx.now(), undefined, asked, who.error.message));
		reportError(ctx, SCOPE, who.error.message);
		return who.error.exit;
	}
	const owner = who.data;
	const ttlMaxMs = remoteTtlMaxMs(ctx.env);
	const checked = checkHostCommand(ctx.env.SSH_ORIGINAL_COMMAND ?? "", { ttlMaxMs });
	if (!checked.success) {
		logServe(ctx, owner, asked, checked.error);
		reportError(ctx, SCOPE, checked.error);
		return EXIT_REFUSED;
	}
	const { name } = checked.data;
	const argv = [...checked.data.argv];
	const refused = leaseRefusal(ctx, name, argv, owner) ?? (await perfSessionRefusal(checked.data, ctx, owner));
	if (refused !== undefined) {
		logServe(ctx, owner, argv, refused);
		reportError(ctx, SCOPE, refused);
		return EXIT_REFUSED;
	}
	logServe(ctx, owner, argv);
	if (name === "claim" && !argv.includes("--ttl")) {
		const wanted = ctx.env.WARDEN_REMOTE_TTL ?? DEFAULT_REMOTE_TTL;
		argv.push("--ttl", clampTtl(wanted, ttlMaxMs) ?? DEFAULT_REMOTE_TTL);
	}
	return (deps.spawn ?? bunSpawn)([...(deps.self ?? selfCommand()), ...argv], childEnv(ctx, owner, opts));
}

/**
 * The served command's env: no owner-picking or log env from the caller, the owner as `WARDEN_HOST_OWNER`, and on a
 * channel the relay opened {@link RELAY_CHANNEL_ENV} (its capacity setting). An ssh session keeps the host's own,
 * plus the tool env `host grant` saved (`hosts/host-env.ts`); a relay channel has the uplink's env.
 */
function childEnv(ctx: CommandContext, owner: HostOwner, opts: ServeOpts): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = { ...ctx.env };
	for (const key of OWNER_ENV) delete env[key];
	delete env[SERVE_LOG_ENV];
	env[HOST_OWNER_ENV] = hostOwnerEnv(owner);
	return opts.relayOwner === undefined ? withHostEnv(env, readHostEnv(ctx.env)) : relayChannelEnv(env);
}

/**
 * `warden __host-serve --key <fingerprint>`: the forced command a `warden host grant` writes into
 * `~/.ssh/authorized_keys`. It runs the one allowed warden command in `SSH_ORIGINAL_COMMAND` (`hosts/allowlist.ts`)
 * as the grant's host owner (`WARDEN_HOST_OWNER`: machine id + user, + org from a relay), stdio passed through. Exit 2 =
 * refused (no grant, a command or flag not allowed, another owner's lease); otherwise the command's own exit code.
 */
export function createHostServeCommand(deps: HostServeDeps = {}) {
	return defineCommand({
		name: "__host-serve",
		summary: "the forced command a warden host grant installs: runs one allowed warden command for a laptop (internal)",
		hidden: true,
		register: (cmd, ctx, done) => {
			cmd
				.option("--key <fingerprint>")
				.option("--relay-owner <json>")
				.action(async (opts) => done(await serve(ctx, deps, opts)));
		},
	});
}

export const hostServeCommand = createHostServeCommand();
