import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { wardenHome } from "@delacour/warden-core/store";
import { sameOwner } from "@delacour/warden-core/types";
import { isSessionId } from "@delacour/warden-perf/shared/session.schema";
import { err, ok, type Result } from "@delacour/warden-types/result";
import { z } from "zod";
import { writeFileAtomic } from "../agent-ui/state";
import { resolveOwner } from "../claim-flags";
import type { CommandContext } from "../context";
import { hostTransportFailure, lookupHost, wardenArgv } from "./remote";
import { safeUnpack } from "./safe-unpack";
import { sshArgv } from "./ssh";
import { UPLOAD_MAX_BYTES, UPLOAD_MAX_ENTRIES, type UploadLimits } from "./upload";

/**
 * Evidence back from a host: `warden host fetch <name> perf <id>` pulls a perf session's directory (report,
 * metrics, traces) as a tar from the host's `__host-send`, which sends it only to whoever holds the session's device.
 */

const perfRoot = (ctx: Pick<CommandContext, "env">) => join(wardenHome(ctx.env), "perf");

function sessionUdid(ctx: CommandContext, id: string): string | undefined {
	try {
		const json: unknown = JSON.parse(readFileSync(join(perfRoot(ctx), id, "session.json"), "utf8"));
		const device: unknown = typeof json === "object" && json !== null ? Reflect.get(json, "device") : undefined;
		const udid: unknown = typeof device === "object" && device !== null ? Reflect.get(device, "udid") : undefined;
		return typeof udid === "string" ? udid : undefined;
	} catch {
		return undefined;
	}
}

/** On the host: why session `id` is not sent to this caller, if it isn't. */
export function perfSendRefusal(ctx: CommandContext, id: string): string | undefined {
	if (!isSessionId(id)) return `${id} is not a perf session id`;
	const udid = sessionUdid(ctx, id);
	if (udid === undefined) return `no perf session ${id} on this host`;
	const me = resolveOwner(ctx);
	const holds = ctx
		.store()
		.listLeasesByOwner(me)
		.some((l) => l.resource.kind === "device" && l.resource.id === udid && sameOwner(l.owner, me));
	return holds ? undefined : `no lease of yours on ${udid}, the device of ${id} (fetch before you release it)`;
}

const storedHolderSchema = z.looseObject({ target: z.looseObject({ holder: z.unknown() }) });

/** Drop the holder's name an older warden wrote into `session.json` (nothing reads it; newer sessions keep a hash). */
function forgetStoredHolder(ctx: CommandContext, id: string): void {
	const file = join(perfRoot(ctx), id, "session.json");
	ctx.store().transaction(() => {
		const stored = storedHolderSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
		if (!stored.success || stored.data.target.holder === undefined) return;
		const { holder: _holder, ...target } = stored.data.target;
		writeFileAtomic(file, `${JSON.stringify({ ...stored.data, target }, null, 2)}\n`);
	});
}

/** On the host: the session's directory as a tar stream (`<id>/…`), with no other owner's name in `session.json`. */
export function packPerfSession(ctx: CommandContext, id: string): ReadableStream<Uint8Array> {
	forgetStoredHolder(ctx, id);
	const proc = Bun.spawn(["tar", "-c", "-f", "-", "-C", perfRoot(ctx), id], { stdout: "pipe", stderr: "ignore" });
	return proc.stdout;
}

/**
 * On the laptop: unpack a tar that holds exactly one top-level directory, named `id`, into `dir`, through
 * {@link safeUnpack}: plain files and directories under `id` only, within `limits` (an upload's caps; a session is
 * far smaller). An earlier copy is replaced only once the new one passed; a refused tar leaves nothing and changes
 * nothing, so a host can never plant a link, fill the disk or replace a sibling of `id`.
 */
export async function unpackInto(
	dir: string,
	id: string,
	input: ReadableStream<Uint8Array>,
	limits: UploadLimits = { maxBytes: UPLOAD_MAX_BYTES, maxEntries: UPLOAD_MAX_ENTRIES }
): Promise<Result<string>> {
	return safeUnpack(input, {
		scratchDir: dir,
		final: join(dir, id),
		expectName: id,
		...limits,
		replace: true,
		verify: async (path) => (lstatSync(path).isDirectory() ? ok(undefined) : err(`${id} is not a directory`)),
	});
}

export type FetchProc = { stdout: ReadableStream<Uint8Array>; stderr: Promise<string>; exited: Promise<number> };
export type FetchSpawn = (argv: readonly string[]) => FetchProc;

const spawnFetch: FetchSpawn = (argv) => {
	const proc = Bun.spawn([...argv], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	return { stdout: proc.stdout, stderr: new Response(proc.stderr).text(), exited: proc.exited };
};

/** Pull perf session `id` from `hostName` into `dir` (default: this machine's perf dir, so `warden perf report` reads it). */
export async function fetchPerfFromHost(
	ctx: CommandContext,
	hostName: string,
	id: string,
	dir: string | undefined,
	deps: { spawn?: FetchSpawn } = {}
): Promise<Result<string>> {
	if (!isSessionId(id)) return err(`${id} is not a perf session id`);
	const host = lookupHost(ctx, hostName);
	if (!host.success) return host;
	const argv = sshArgv(host.data, wardenArgv(host.data, ["__host-send", "--perf", id]), { home: wardenHome(ctx.env) });
	const proc = (deps.spawn ?? spawnFetch)(argv);
	const [unpacked, code, stderr] = await Promise.all([
		unpackInto(dir ?? perfRoot(ctx), id, proc.stdout),
		proc.exited,
		proc.stderr,
	]);
	if (code === 0 && unpacked.success) return unpacked;
	const why = stderr.trim().split("\n").at(-1) || (unpacked.success ? `exited ${code}` : unpacked.error);
	return err(hostTransportFailure(host.data, code, stderr, 1) ?? `${hostName}: ${why}`);
}
