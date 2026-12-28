import { listHosts, putHost } from "@delacour/warden-core/hosts/registry";
import { ok, type Result } from "@delacour/warden-types/result";
import { defineCommand } from "../command";
import type { CommandContext } from "../context";
import type { RelayFailure } from "../hosts/relay-dial";

const SCOPE = "__relay-dial";
const FAILED = 255;

type DialFlags = {
	api?: string;
	hostId?: string;
	name?: string;
	relayUrl?: string;
	network?: string;
	account?: string;
	organization?: string;
};

type DialTarget = { apiUrl: string; hostId: string; relayUrl?: string | undefined; network?: "tailnet" };

async function fail(failure: RelayFailure): Promise<number> {
	const { relayFailureLine } = await import("../hosts/relay-dial");
	process.stderr.write(relayFailureLine(failure));
	return FAILED;
}

/**
 * A record written before runners carried their relay address has none: look the runner up again (`GET /v1/hosts`,
 * same account and org) and keep the address on every local record of that runner. Never guessed from the API URL.
 */
async function relayUrlFor(
	ctx: CommandContext,
	flags: { relayUrl?: string | undefined; hostId: string },
	api: import("../remote/api").WardenApi
): Promise<Result<string, RelayFailure>> {
	if (flags.relayUrl !== undefined) return ok(flags.relayUrl);
	const listed = await api.listHosts();
	if (!listed.success) {
		if (listed.error.kind === "unauthorized") return { success: false, error: { kind: "session" } };
		return {
			success: false,
			error: { kind: "relay", message: `could not look the runner up: ${listed.error.message}` },
		};
	}
	const runner = listed.data.find((h) => h.id === flags.hostId);
	if (runner === undefined) return { success: false, error: { kind: "no-access" } };
	if (runner.relayUrl === undefined) {
		return { success: false, error: { kind: "relay", message: "the API gave no relay address for this runner" } };
	}
	const store = ctx.store();
	for (const host of listHosts(store)) {
		if (host.relay?.hostId === flags.hostId && host.relay.relayUrl === undefined) {
			putHost(store, { ...host, relay: { ...host.relay, relayUrl: runner.relayUrl } });
		}
	}
	return ok(runner.relayUrl);
}

/**
 * `__relay-dial --api <url> --host-id <id> [--name <host>] [--relay-url <relay>] [--network tailnet] [--account a] [--organization o] -- <cmd…>`: what
 * `sshArgv` runs for a relayed host, with ssh's stdio and exit codes. Takes the relay from argv (not the registry):
 * `host add --cloud` dials before it records the host. The dial goes to `--relay-url` (the runner's relay service),
 * never to `--api`, which is only asked for that address when the record predates it.
 * `--name` is the local host it is for, so a record whose runner is gone can be named. A runner that takes laptops over
 * Tailscale only (`--network`, or what a local record of it says by now) is dialled there (`hosts/direct-dial.ts`).
 * A runner that is gone, with its name enrolled again in the same organization, is dialled as the new one, once and only
 * while nothing was sent or printed; the command that started this one says so (`hosts/runner-replaced.ts`).
 * A record that is not moved gets the cause and the fix instead (`hosts/stale-record.ts`).
 */
async function relayDial(ctx: CommandContext, flags: DialFlags, cmd: string[]): Promise<number> {
	if (flags.api === undefined || flags.hostId === undefined) {
		return fail({ kind: "relay", message: "--api and --host-id are required" });
	}
	const [
		{ authContext, authedApi, pinOf },
		{ dialThroughRelay, dialUrl, relayFailureLine, StdinFeed, RELAY_FAILED },
		{ laptopMachineId },
		{ dialDirect, dialRunner },
		{ dropTicket, ticketSource },
		{ knownNetwork, learnNetwork },
		{ LAPTOP_TAILSCALE_BINARIES, tailnetIp },
		{ adoptReplacement, replacementOf },
		{ explainNoAccess },
	] = await Promise.all([
		import("../remote/session"),
		import("../hosts/relay-dial"),
		import("../hosts/setup"),
		import("../hosts/direct-dial"),
		import("../hosts/direct-tickets"),
		import("../hosts/runner-network"),
		import("../hosts/tailscale"),
		import("../hosts/runner-replaced"),
		import("../hosts/stale-record"),
	]);
	const pin = {
		...(flags.account !== undefined ? { account: flags.account } : {}),
		...(flags.organization !== undefined ? { organizationId: flags.organization } : {}),
	};
	const auth = authContext(ctx, pin);
	if (!auth.success || auth.data.kind === "none") return fail({ kind: "session" });
	const a = auth.data;
	const token = a.kind === "env" ? a.token : a.credentials.token;
	const authed = authedApi(ctx, pin);
	if (!authed.success) return fail({ kind: "session" });
	const { api } = authed.data;
	const pinned = { apiUrl: flags.api, hostId: flags.hostId };
	const machine = laptopMachineId(ctx);
	const organization = a.organization !== undefined ? { organization: a.organization } : {};
	const stdin = new StdinFeed(Bun.stdin.stream());
	const io = {
		cmd,
		out: (chunk: Uint8Array) => void process.stdout.write(chunk),
		err: (chunk: Uint8Array) => void process.stderr.write(chunk),
	};
	const dial = ({ apiUrl, hostId, relayUrl: known, network }: DialTarget) => {
		const runner = { apiUrl, hostId };
		return dialRunner({
			// a parent that runs many commands may still hold the record as it was when it started
			network: knownNetwork(ctx.store(), runner) ?? network ?? "any",
			learned: (network) => learnNetwork(ctx.store(), runner, network),
			relay: async () => {
				const refused = (failure: RelayFailure) => ({ code: RELAY_FAILED, failure, untouched: true });
				const relayUrl = await relayUrlFor(ctx, { relayUrl: known, hostId }, api);
				if (!relayUrl.success) return refused(relayUrl.error);
				const url = dialUrl(relayUrl.data, hostId);
				if (!url.success) return refused({ kind: "bad-relay-url", why: url.error });
				return dialThroughRelay({ ...io, ...organization, url: url.data, token, machine }, stdin);
			},
			direct: () =>
				dialDirect(
					{
						...io,
						lookup: () => tailnetIp(ctx.exec, LAPTOP_TAILSCALE_BINARIES),
						tickets: ticketSource({
							env: ctx.env,
							api,
							hostId,
							holder: { apiUrl: authed.data.apiUrl, token, ...organization, machine },
							now: () => ctx.now(),
						}),
					},
					stdin
				),
		});
	};
	const network: Pick<DialTarget, "network"> = flags.network === "tailnet" ? { network: "tailnet" } : {};
	// a parent that runs many commands may still hold the id from before the runner was enrolled again
	const target = replacementOf(ctx.store(), pinned) ?? { ...pinned, relayUrl: flags.relayUrl, ...network };
	let dialled: DialTarget = target;
	let end = await dial(target);
	let runners: ReturnType<typeof api.listHosts> | undefined;
	if (end.failure?.kind === "no-access" && end.untouched && authed.data.apiUrl === target.apiUrl) {
		runners = api.listHosts();
		const listed = await runners;
		const moved = adoptReplacement(ctx.store(), target, {
			organization: authed.data.organization,
			runners: listed.success ? listed.data : [],
		});
		// a command started at the same time may have moved the record first, so there was none left to move
		const next = moved?.relay ?? replacementOf(ctx.store(), target);
		if (next !== undefined) {
			dropTicket(ctx.env, target.hostId);
			runners = undefined;
			dialled = next;
			end = await dial(next);
		}
	}
	if (end.failure === undefined) return end.code;
	let { failure } = end;
	if (failure.kind === "no-access") {
		const active = authedApi(ctx);
		failure = await explainNoAccess(ctx.store(), {
			name: flags.name,
			runner: { apiUrl: dialled.apiUrl, hostId: dialled.hostId },
			sessionApiUrl: authed.data.apiUrl,
			pinned: pinOf(authed.data),
			active: active.success ? pinOf(active.data) : undefined,
			listRunners: () => runners ?? api.listHosts(),
		});
	}
	process.stderr.write(relayFailureLine(failure));
	return end.code;
}

export const relayDialCommand = defineCommand({
	name: SCOPE,
	summary: "run one command on a relayed host through the relay, like ssh would (internal)",
	hidden: true,
	register: (cmd, ctx, done) => {
		cmd
			.option("--api <url>")
			.option("--host-id <id>")
			.option("--name <host>")
			.option("--relay-url <url>")
			.option("--network <network>")
			.option("--account <name>")
			.option("--organization <id>")
			.argument("[cmd...]")
			.action(async (words, opts) => done(await relayDial(ctx, opts, words)));
	},
});
