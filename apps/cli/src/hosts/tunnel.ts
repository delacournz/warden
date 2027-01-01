import { claimError } from "@delacour/warden-core/claim-errors";
import type { HostRecord } from "@delacour/warden-core/hosts/registry";
import { wardenHome } from "@delacour/warden-core/store";
import type { Platform } from "@delacour/warden-core/types";
import { err, ok, type Result } from "@delacour/warden-types/result";
import type { CommandContext } from "../context";
import { remoteTtl } from "./claim";
import type { ForwardDeps } from "./forward";
import { lookupHost, parseJsonOutput, remoteFailure, wardenArgv, wardenJson } from "./remote";
import { classifySshFailure, sshArgv } from "./ssh";

/**
 * Laptop side of `warden dev --host`: Metro stays here, and one `ssh -R` makes it answer on the host's loopback
 * (`forward.ts` on a runner, which has no ssh).
 * The host leases the far port (`port claim`) and holds it in `__host-tunnel` while the ssh lives.
 */

/** first port tried on the host for a forwarded Metro */
export const HOST_METRO_FROM = 8091;
const CLOSE_GRACE_MS = 3_000;

/** Where an app on the host's device reaches the forwarded Metro: the host's loopback (Android: via 10.0.2.2). */
export function hostMetroUrl(platform: Platform, port: number): string {
	return `http://${platform === "android" ? "10.0.2.2" : "127.0.0.1"}:${port}`;
}

export type TunnelTarget = { remotePort: number; localPort: number; leaseId: string };

/**
 * The tunnel's ssh: `-R` failing hard, its own connection (a shared master would outlive it), `__host-tunnel`. The
 * bind is spelled `127.0.0.1`: a grant's `permitlisten` matches that, not the `localhost` ssh sends for a bare port.
 */
export function tunnelArgv(host: HostRecord, home: string, t: TunnelTarget): string[] {
	const cmd = wardenArgv(host, ["__host-tunnel", "--port", String(t.remotePort), "--lease", t.leaseId, "--json"]);
	return sshArgv(host, cmd, {
		home,
		control: false,
		forwards: ["-o", "ExitOnForwardFailure=yes", "-R", `127.0.0.1:${t.remotePort}:127.0.0.1:${t.localPort}`],
	});
}

/** The tunnel's ssh process: stdout lines, stderr once it exits; `end` closes stdin (the host then lets go). */
export type TunnelProc = {
	lines: AsyncIterable<string>;
	stderr: Promise<string>;
	exited: Promise<number>;
	end: () => void;
	kill: () => void;
};

export type TunnelSpawn = (argv: readonly string[]) => TunnelProc;

async function* splitLines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
	const decoder = new TextDecoder();
	let buffered = "";
	for await (const chunk of stream) {
		buffered += decoder.decode(chunk, { stream: true });
		let at = buffered.indexOf("\n");
		while (at >= 0) {
			yield buffered.slice(0, at);
			buffered = buffered.slice(at + 1);
			at = buffered.indexOf("\n");
		}
	}
	if (buffered !== "") yield buffered;
}

export const spawnTunnel: TunnelSpawn = (argv) => {
	const proc = Bun.spawn([...argv], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
	return {
		lines: splitLines(proc.stdout),
		stderr: new Response(proc.stderr).text(),
		exited: proc.exited,
		end: () => {
			try {
				void proc.stdin.end();
			} catch {
				// already closed
			}
		},
		kill: () => proc.kill("SIGTERM"),
	};
};

export type Tunnel = {
	remotePort: number;
	/** resolves with the exit code of what carries it when the tunnel drops */
	exited: Promise<number>;
	/** hang up (the host releases its port), SIGTERM after a grace period */
	close: () => Promise<void>;
};

type ClaimedPort = { leaseId: string; port: number };

function parseClaimedPort(json: unknown): ClaimedPort | undefined {
	const first: unknown = Array.isArray(json) ? json[0] : undefined;
	if (typeof first !== "object" || first === null) return undefined;
	const id: unknown = Reflect.get(first, "id");
	const resource: unknown = Reflect.get(first, "resource");
	const port: unknown = typeof resource === "object" && resource !== null ? Reflect.get(resource, "port") : undefined;
	return typeof id === "string" && typeof port === "number" ? { leaseId: id, port } : undefined;
}

async function claimHostPort(ctx: CommandContext, host: HostRecord, from: number): Promise<Result<ClaimedPort>> {
	const args = ["port", "claim", "--from", String(from), "--ttl", remoteTtl(ctx.env), "--json"];
	const ran = await wardenJson(ctx, host, args);
	if (!ran.success) return ran;
	const claimed = parseClaimedPort(ran.data.json);
	if (ran.data.exitCode === 0 && claimed !== undefined) return ok(claimed);
	return err(`${host.name}: no port for Metro: ${remoteFailure(ran.data.json)?.message ?? "port claim failed"}`);
}

/** The first line that settles the tunnel: ready, the host's failure, or ssh exiting first. */
async function firstAnswer(proc: TunnelProc): Promise<{ ready: true } | { ready: false; message?: string }> {
	for await (const line of proc.lines) {
		const json = parseJsonOutput(line);
		if (typeof json !== "object" || json === null) continue;
		if (Reflect.get(json, "ready") === true) return { ready: true };
		const failure = remoteFailure(json);
		if (failure !== undefined) return { ready: false, message: failure.message };
	}
	return { ready: false };
}

/** what to do when the host's sshd would not open the forward: the port is taken there, or the grant does not list it */
const FORWARD_REFUSED_HINT = (name: string): string =>
	`the port is in use there, or this laptop's grant does not allow it: run warden host setup ${name} again; port 8081 (a bare React Native Android app) also needs --bare-android on the host: warden host grant --key <this laptop's key> --bare-android, or on its warden host attach`;

async function sshFailure(host: HostRecord, proc: TunnelProc): Promise<string> {
	const code = await proc.exited;
	const stderr = (await proc.stderr).trim();
	const kind = classifySshFailure(code, stderr);
	const why = stderr.split("\n").at(-1) || `ssh exited ${code}`;
	if (/forwarding failed/i.test(stderr)) return `${host.name}: ${why} (${FORWARD_REFUSED_HINT(host.name)})`;
	return kind !== undefined ? claimError({ code: kind }, `${host.name}: ${why}`) : `${host.name}: ${why}`;
}

export type OpenTunnelDeps = {
	spawn?: TunnelSpawn;
	/** the host port the forward has to be on (default: any from {@link HOST_METRO_FROM}) */
	remotePort?: number;
	/** test seam: the forward to a runner */
	forward?: ForwardDeps;
};

/** why `dev --host` there is refused for a bare app on an emulator: a runner opens no port outside `FORWARD_PORTS` */
export const RELAY_NO_BARE_ANDROID =
	"is reached without ssh, and a bare React Native app on an Android emulator only dials port 8081, which warden forwards over ssh only: use a dev client, or add the host over ssh (warden host add)";

/**
 * Lease a port on `hostName`, forward it to `localPort` here, and wait until the host sees Metro through it: one
 * `ssh -R`, or `__host-forward` (`forward.ts`) on a runner, which no ssh reaches.
 */
export async function openTunnel(
	ctx: CommandContext,
	hostName: string,
	localPort: number,
	deps: OpenTunnelDeps = {}
): Promise<Result<Tunnel>> {
	const host = lookupHost(ctx, hostName);
	if (!host.success) return host;
	const relayed = host.data.relay !== undefined;
	if (relayed && deps.remotePort !== undefined) return err(`${hostName} ${RELAY_NO_BARE_ANDROID}`);
	const claimed = await claimHostPort(ctx, host.data, deps.remotePort ?? HOST_METRO_FROM);
	if (!claimed.success) return claimed;
	const release = (leaseId: string) => wardenJson(ctx, host.data, ["port", "release", "--lease", leaseId, "--json"]);
	if (deps.remotePort !== undefined && claimed.data.port !== deps.remotePort) {
		await release(claimed.data.leaseId);
		return err(
			`port ${deps.remotePort} is in use on ${hostName}: a bare React Native app on an emulator only dials it (10.0.2.2:${deps.remotePort}); stop what holds it there (an earlier dev --host session that lost its connection can hold it until the host's ssh drops that connection)`
		);
	}
	const home = wardenHome(ctx.env);
	const target = { remotePort: claimed.data.port, localPort, leaseId: claimed.data.leaseId };
	if (relayed) {
		const { openForward } = await import("./forward");
		const forward = await openForward(ctx, host.data, target, deps.forward);
		if (forward.success) return ok({ remotePort: target.remotePort, ...forward.data });
		await release(target.leaseId);
		return forward;
	}
	const proc = (deps.spawn ?? spawnTunnel)(tunnelArgv(host.data, home, target));
	const answer = await firstAnswer(proc);
	if (!answer.ready) {
		proc.end();
		const message = answer.message !== undefined ? `${hostName}: ${answer.message}` : await sshFailure(host.data, proc);
		await release(target.leaseId);
		return err(message);
	}
	const close = async () => {
		proc.end();
		const gone = await Promise.race([proc.exited.then(() => true), Bun.sleep(CLOSE_GRACE_MS).then(() => false)]);
		if (!gone) proc.kill();
	};
	return ok({ remotePort: target.remotePort, exited: proc.exited, close });
}
