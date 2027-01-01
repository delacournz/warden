import { connect, type Socket } from "node:net";
import type { HostRecord } from "@delacour/warden-core/hosts/registry";
import { wardenHome } from "@delacour/warden-core/store";
import { err, ok, type Result } from "@delacour/warden-types/result";
import type { CommandContext } from "../context";
import { createPortMux, MUX_VERSION } from "./port-mux";
import { hostTransportFailure, lastLines, runOnHost, wardenArgv } from "./remote";
import { sshArgv } from "./ssh";

/**
 * Laptop side of `warden dev --host` on a runner reached through the relay or over Tailscale: one `__host-forward`
 * there, and a connection to Metro here for each one it accepts. Only this machine's own Metro port is ever dialled.
 */

/** both ends ping this often, so a path that died silently is noticed in about a minute */
export const PEER_PING_MS = 15_000;
export const PEER_PINGS_MISSED_MAX = 4;
/** longer than the host's own wait for Metro (`TUNNEL_READY_TIMEOUT_MS`), whose reason is the better one */
const READY_TIMEOUT_MS = 40_000;
const CLOSE_GRACE_MS = 3_000;
/** how a host refuses a command it does not know */
const REFUSED_EXIT = 2;

/** `__host-forward` as a child process: bytes both ways, stderr once it exits. */
export type ForwardProc = {
	output: ReadableStream<Uint8Array>;
	stderr: Promise<string>;
	exited: Promise<number>;
	write: (frame: Uint8Array) => void;
	/** close its stdin: the host lets go */
	end: () => void;
	kill: () => void;
};

export type ForwardSpawn = (argv: readonly string[], env: Record<string, string | undefined>) => ForwardProc;

export const spawnForward: ForwardSpawn = (argv, env) => {
	const proc = Bun.spawn([...argv], { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
	const quietly = (fn: () => unknown): void => {
		try {
			void Promise.resolve(fn()).catch(() => undefined);
		} catch {
			// it is gone: `exited` says so
		}
	};
	return {
		output: proc.stdout,
		stderr: new Response(proc.stderr).text(),
		exited: proc.exited,
		write: (frame) =>
			quietly(() => {
				proc.stdin.write(frame);
				return proc.stdin.flush();
			}),
		end: () => quietly(() => proc.stdin.end()),
		kill: () => proc.kill("SIGTERM"),
	};
};

const tooOld = (host: HostRecord): string =>
	`${host.name}: its warden${host.version !== undefined ? ` (${host.version})` : ""} is too old to reach Metro on this machine: run warden update on it (a runner's service also updates itself while nothing is leased), then try again`;

/**
 * The host's warden does not know the command. A runner also exits 2 while it updates or has no channel free: those
 * words are passed on, since an update would not help.
 */
const unknownThere = (code: number, stderr: string): boolean =>
	code === REFUSED_EXIT && /`__host-forward\b[^`]*` is not allowed/.test(stderr);

function versionOf(stdout: string): unknown {
	try {
		const doc: unknown = JSON.parse(stdout);
		return typeof doc === "object" && doc !== null ? Reflect.get(doc, "v") : undefined;
	} catch {
		return undefined;
	}
}

/** Whether the host's warden can forward Metro: asked before a device is claimed there and a build sent. */
export async function checkForward(ctx: CommandContext, host: HostRecord): Promise<Result<void>> {
	const ran = await runOnHost(ctx, host, wardenArgv(host, ["__host-forward", "--check"]));
	if (!ran.success) return ran;
	const { exitCode, stdout, stderr } = ran.data;
	if (exitCode === 0 && versionOf(stdout) === MUX_VERSION) return ok(undefined);
	if (exitCode === 0 || unknownThere(exitCode, stderr)) return err(tooOld(host));
	return err(`${host.name}: ${lastLines(stderr || stdout) || `the forward check exited ${exitCode}`}`);
}

type Answer = { ready: true } | { ready: false; message: string };

/** The host's word on the forward; undefined for a message that settles nothing (a ping). */
function answerOf(host: HostRecord, message: unknown): Answer | undefined {
	if (typeof message !== "object" || message === null) return undefined;
	const t: unknown = Reflect.get(message, "t");
	if (t === "ready") {
		return Reflect.get(message, "v") === MUX_VERSION ? { ready: true } : { ready: false, message: tooOld(host) };
	}
	if (t !== "failed") return undefined;
	const why: unknown = Reflect.get(message, "message");
	return { ready: false, message: `${host.name}: ${typeof why === "string" ? why : "the forward failed there"}` };
}

export type ForwardDeps = {
	spawn?: ForwardSpawn;
	/** a connection to Metro here */
	dial?: (port: number) => Socket;
	readyTimeoutMs?: number;
	pingMs?: number;
};

export type Forward = { exited: Promise<number>; close: () => Promise<void> };

/** Metro on `localPort` here, answering on the host's loopback at `remotePort`, which `leaseId` holds there. */
export async function openForward(
	ctx: CommandContext,
	host: HostRecord,
	target: { remotePort: number; localPort: number; leaseId: string },
	deps: ForwardDeps = {}
): Promise<Result<Forward>> {
	const args = ["__host-forward", "--port", String(target.remotePort), "--lease", target.leaseId];
	const argv = sshArgv(host, wardenArgv(host, args), { home: wardenHome(ctx.env), control: false });
	const proc = (deps.spawn ?? spawnForward)(argv, ctx.env);
	const dial = deps.dial ?? ((port: number) => connect({ host: "127.0.0.1", port, allowHalfOpen: true }));

	let settle: (answer: Answer) => void = () => {};
	const answered = new Promise<Answer>((resolve) => {
		settle = resolve;
	});
	let quiet = 0;
	const mux = createPortMux({
		send: proc.write,
		dial: () => dial(target.localPort),
		onBroken: (why) => {
			settle({ ready: false, message: `${host.name}: the forward broke (${why})` });
			proc.kill();
		},
		onMessage: (message) => {
			const answer = answerOf(host, message);
			if (answer !== undefined) settle(answer);
		},
	});
	const pings = setInterval(() => {
		if (quiet++ >= PEER_PINGS_MISSED_MAX) proc.kill();
		else mux.say({ t: "ping" });
	}, deps.pingMs ?? PEER_PING_MS);
	const read = async (): Promise<void> => {
		for await (const chunk of proc.output) {
			quiet = 0;
			mux.feed(chunk);
		}
	};
	const drained = read().catch(() => undefined);
	const exited = proc.exited.then(async (code) => {
		clearInterval(pings);
		// its last words may still be in the pipe
		await Promise.race([drained, Bun.sleep(500)]);
		mux.stop();
		return code;
	});
	void exited.then(async (code) => {
		const stderr = await proc.stderr;
		if (unknownThere(code, stderr)) return settle({ ready: false, message: tooOld(host) });
		const failure = hostTransportFailure(host, code, stderr);
		settle({ ready: false, message: failure ?? `${host.name}: ${lastLines(stderr) || `the forward exited ${code}`}` });
	});
	const close = async (): Promise<void> => {
		proc.end();
		const gone = await Promise.race([exited.then(() => true), Bun.sleep(CLOSE_GRACE_MS).then(() => false)]);
		if (!gone) proc.kill();
	};

	const timer = setTimeout(
		() => settle({ ready: false, message: `${host.name}: the forward to Metro did not come up in time` }),
		deps.readyTimeoutMs ?? READY_TIMEOUT_MS
	);
	const answer = await answered;
	clearTimeout(timer);
	if (answer.ready) return ok({ exited, close });
	await close();
	return err(answer.message);
}
