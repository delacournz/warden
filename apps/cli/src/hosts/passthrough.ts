import { wardenHome } from "@delacour/warden-core/store";
import type { Owner } from "@delacour/warden-core/types";
import { sameOwner } from "@delacour/warden-core/types";
import { err, ok, type Result } from "@delacour/warden-types/result";
import type { CommandContext } from "../context";
import { partialEscapeAt, sanitizeRemote } from "../dev-tui/ansi";
import { reportClaimFailure } from "../physical-lock";
import { type HostLease, hostLeases } from "./claim";
import { parseRelayFailureLine } from "./relay-dial";
import { hostTransportFailure, lookupHost, reportHostFailure, wardenArgv } from "./remote";
import { showReplacedNote } from "./runner-replaced";
import { sshArgv } from "./ssh";

/**
 * `warden host run <name> -- <cmd…>` (`warden --host <name> <cmd…>`): one allowed warden command run on the host
 * (perf, golden ls/ensure, builds ls, capacity, queue, …), output and exit code as if it ran here. The host's
 * allowlist decides what may run; here only the caller's lease ids are swapped for the host's.
 */

/** `perf` subcommands that read sessions, not a device: no lease is added for them */
const PERF_SESSION_READS = new Set(["report", "query", "diff", "ls", "tools"]);

function leaseFlag(args: readonly string[]): { at: number; inline: boolean; id: string } | undefined {
	for (let at = 0; at < args.length; at++) {
		const word = args[at] ?? "";
		if (word === "--lease" && args[at + 1] !== undefined) return { at, inline: false, id: args[at + 1] ?? "" };
		if (word.startsWith("--lease=")) return { at, inline: true, id: word.slice("--lease=".length) };
	}
	return undefined;
}

function mine(ctx: CommandContext, owner: Owner): HostLease[] {
	return hostLeases(ctx.store().listLeasesByOwner(owner)).filter((l) => sameOwner(l.owner, owner));
}

/** `args` for the host: a local host lease id → the host's id; a device-bound `perf` gets the only lease there. */
export function passthroughArgs(
	ctx: CommandContext,
	owner: Owner,
	hostName: string,
	args: readonly string[]
): Result<string[]> {
	const out = [...args];
	const flag = leaseFlag(out);
	const leases = mine(ctx, owner);
	if (flag !== undefined) {
		const local = leases.find((l) => l.id === flag.id);
		if (local === undefined) return ok(out);
		if (local.resource.host !== hostName) return err(`${flag.id} is on ${local.resource.host}, not ${hostName}`);
		const remote = local.resource.remoteLeaseId;
		if (flag.inline) out[flag.at] = `--lease=${remote}`;
		else out[flag.at + 1] = remote;
		return ok(out);
	}
	if (out[0] !== "perf" || PERF_SESSION_READS.has(out[1] ?? "")) return ok(out);
	const there = leases.filter((l) => l.resource.host === hostName);
	const [only] = there;
	if (there.length === 1 && only !== undefined) return ok([...out, "--lease", only.resource.remoteLeaseId]);
	if (there.length === 0) return err(`no device of yours on ${hostName}: warden claim <platform> --host ${hostName}`);
	return err(`${there.length} devices of yours on ${hostName}: pass --lease <id> (warden ls --hosts)`);
}

export type PassthroughSpawnOptions = {
	/** a relayed host: the dial's own `relay[<kind>]:` line is kept (for `hostTransportFailure`) but not shown */
	holdRelayLines?: boolean;
	/** the command prints text, not `--json`: its stdout goes through the terminal filter too */
	filterStdout?: boolean;
};

export type PassthroughSpawn = (
	argv: readonly string[],
	opts?: PassthroughSpawnOptions
) => Promise<{ exitCode: number; stderr: string }>;

const RELAY_MARK = "relay[";

/**
 * stderr text → `write`, minus any whole `relay[<kind>]: …` line (`parseRelayFailureLine`): those are printed once,
 * formatted, by `reportHostFailure`. Only a line that could still become one is held until its newline; the rest is
 * written as it comes (progress output keeps streaming).
 */
export function relayLineFilter(write: (text: string) => void): { push: (text: string) => void; end: () => void } {
	let held = "";
	let passing = false;
	const couldBeRelayLine = (start: string) => RELAY_MARK.startsWith(start) || start.startsWith(RELAY_MARK);
	/** one piece of a line (`ends` = it carries the newline) */
	const piece = (text: string, ends: boolean) => {
		if (passing) write(text);
		else {
			held += text;
			if (ends) {
				if (parseRelayFailureLine(held) === undefined) write(held);
				held = "";
			} else if (!couldBeRelayLine(held)) {
				write(held);
				held = "";
				passing = true;
			}
		}
		if (ends) passing = false;
	};
	return {
		push(text) {
			const parts = text.split("\n");
			parts.forEach((part, i) => {
				const ends = i < parts.length - 1;
				if (ends || part !== "") piece(ends ? `${part}\n` : part, ends);
			});
		},
		end() {
			if (held !== "" && parseRelayFailureLine(held) === undefined) write(held);
			held = "";
		},
	};
}

/**
 * A host's terminal output → `write`, through `sanitizeRemote` as it streams: text, line breaks, colours and a live
 * display's redraw pass; any other escape sequence or control character the host sent is dropped. Only an escape
 * sequence cut off by the end of a chunk is held until the rest arrives.
 */
export function remoteTextFilter(write: (text: string) => void): { push: (text: string) => void; end: () => void } {
	let held = "";
	const emit = (text: string) => {
		const clean = sanitizeRemote(text);
		if (clean !== "") write(clean);
	};
	return {
		push(text) {
			const all = held + text;
			const cut = partialEscapeAt(all);
			held = all.slice(cut);
			emit(all.slice(0, cut));
		},
		end() {
			emit(held);
			held = "";
		},
	};
}

async function pump(stream: ReadableStream<Uint8Array>, onText: (text: string) => void): Promise<void> {
	const decoder = new TextDecoder();
	for await (const chunk of stream) onText(decoder.decode(chunk, { stream: true }));
	const rest = decoder.decode();
	if (rest !== "") onText(rest);
}

/**
 * stdin is the terminal's. stdout and stderr are the host's text: each is shown as it comes through
 * {@link remoteTextFilter}, except a `--json` command's stdout (`filterStdout: false`), which is the host's bytes
 * unchanged. stderr is also kept as it was, to tell ssh's own failure apart.
 */
export function passthroughSpawn(sink: { out: (text: string) => void; err: (text: string) => void }): PassthroughSpawn {
	return async (argv, opts) => {
		const filterStdout = opts?.filterStdout === true;
		const proc = Bun.spawn([...argv], { stdin: "inherit", stdout: filterStdout ? "pipe" : "inherit", stderr: "pipe" });
		let stderr = "";
		const relay = opts?.holdRelayLines ? relayLineFilter(sink.err) : undefined;
		const shownErr = remoteTextFilter(relay === undefined ? sink.err : (text) => relay.push(text));
		const shownOut = remoteTextFilter(sink.out);
		await Promise.all([
			pump(proc.stderr, (text) => {
				shownErr.push(text);
				stderr += text;
			}),
			proc.stdout === undefined ? undefined : pump(proc.stdout, (text) => shownOut.push(text)),
		]);
		shownOut.end();
		shownErr.end();
		relay?.end();
		return { exitCode: await proc.exited, stderr };
	};
}

const spawnPassthrough: PassthroughSpawn = passthroughSpawn({
	out: (text) => void process.stdout.write(text),
	err: (text) => void process.stderr.write(text),
});

export type PassthroughDeps = { spawn?: PassthroughSpawn; tty?: boolean; owner?: Owner };

/** Run `args` with the host's warden; returns its exit code (ssh's own failure: the `HOST_*` code's exit). */
export async function runPassthrough(
	ctx: CommandContext,
	hostName: string,
	args: readonly string[],
	deps: PassthroughDeps
): Promise<number> {
	const host = lookupHost(ctx, hostName);
	if (!host.success) return reportClaimFailure(ctx, "host run", host.error);
	const { resolveOwner } = await import("../claim-flags");
	const remoteArgs = passthroughArgs(ctx, deps.owner ?? resolveOwner(ctx), hostName, args);
	if (!remoteArgs.success) return reportClaimFailure(ctx, "host run", remoteArgs.error);
	const home = wardenHome(ctx.env);
	const argv = sshArgv(host.data, wardenArgv(host.data, remoteArgs.data), {
		home,
		...(deps.tty ? { forwards: ["-t"] } : {}),
	});
	const ran = await (deps.spawn ?? spawnPassthrough)(argv, {
		holdRelayLines: host.data.relay !== undefined,
		filterStdout: !args.includes("--json"),
	});
	if (host.data.relay !== undefined) showReplacedNote(ctx, hostName);
	const failure = hostTransportFailure(host.data, ran.exitCode, ran.stderr, 1);
	return failure === undefined ? ran.exitCode : reportHostFailure(ctx, "host run", failure);
}
