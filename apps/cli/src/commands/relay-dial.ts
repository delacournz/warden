import { listHosts, putHost } from "@delacour/warden-core/hosts/registry";
import { ok, type Result } from "@delacour/warden-types/result";
import { defineCommand } from "../command";
import type { CommandContext } from "../context";
import type { RelayFailure } from "../hosts/relay-dial";

const SCOPE = "__relay-dial";
const FAILED = 255;

type DialFlags = { api?: string; hostId?: string; relayUrl?: string; account?: string; organization?: string };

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
	flags: DialFlags & { hostId: string },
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
 * `__relay-dial --api <url> --host-id <id> [--relay-url <relay>] [--account a] [--organization o] -- <cmd…>`: what
 * `sshArgv` runs for a relayed host, with ssh's stdio and exit codes. Takes the relay from argv (not the registry):
 * `host add --cloud` dials before it records the host. The dial goes to `--relay-url` (the runner's relay service),
 * never to `--api`, which is only asked for that address when the record predates it.
 */
async function relayDial(ctx: CommandContext, flags: DialFlags, cmd: string[]): Promise<number> {
	if (flags.api === undefined || flags.hostId === undefined) {
		return fail({ kind: "relay", message: "--api and --host-id are required" });
	}
	const [{ authContext, authedApi }, { dialRelay, dialUrl }, { laptopMachineId }] = await Promise.all([
		import("../remote/session"),
		import("../hosts/relay-dial"),
		import("../hosts/setup"),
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
	const relayUrl = await relayUrlFor(ctx, { ...flags, hostId: flags.hostId }, authed.data.api);
	if (!relayUrl.success) return fail(relayUrl.error);
	const url = dialUrl(relayUrl.data, flags.hostId);
	if (!url.success) return fail({ kind: "bad-relay-url", why: url.error });
	return dialRelay({
		url: url.data,
		token,
		...(a.organization !== undefined ? { organization: a.organization } : {}),
		machine: laptopMachineId(ctx),
		cmd,
		stdin: Bun.stdin.stream(),
		out: (chunk) => void process.stdout.write(chunk),
		err: (chunk) => void process.stderr.write(chunk),
	});
}

export const relayDialCommand = defineCommand({
	name: SCOPE,
	summary: "run one command on a relayed host through warden-api, like ssh would (internal)",
	hidden: true,
	register: (cmd, ctx, done) => {
		cmd
			.option("--api <url>")
			.option("--host-id <id>")
			.option("--relay-url <url>")
			.option("--account <name>")
			.option("--organization <id>")
			.argument("[cmd...]")
			.action(async (words, opts) => done(await relayDial(ctx, opts, words)));
	},
});
