import { defineCommand } from "../command";
import type { CommandContext } from "../context";
import { reportError } from "../output";

const SCOPE = "__host-forward";

type ForwardOpts = { port?: string; lease?: string; check?: true };

async function forward(ctx: CommandContext, opts: ForwardOpts): Promise<number> {
	if (opts.check) {
		const { MUX_VERSION } = await import("../hosts/port-mux");
		ctx.out(JSON.stringify({ ok: true, v: MUX_VERSION }));
		return 0;
	}
	const port = Number(opts.port);
	if (!Number.isInteger(port) || opts.lease === undefined) {
		reportError(ctx, SCOPE, "--port <port> and --lease <id> are required");
		return 1;
	}
	const { serveForward } = await import("../hosts/forward-serve");
	return serveForward(
		ctx,
		{ port, leaseId: opts.lease },
		{
			stdin: Bun.stdin.stream(),
			write: (frame) => void process.stdout.write(frame),
			onSignal: (fn) => {
				process.once("SIGTERM", fn);
				return () => void process.off("SIGTERM", fn);
			},
		}
	);
}

/** `__host-forward`: on a runner, the far end of `warden dev --host` with no ssh: Metro's connections over stdio. */
export const hostForwardCommand = defineCommand({
	name: SCOPE,
	summary: "answer for a laptop's Metro on this host's loopback, over stdin and stdout (internal)",
	hidden: true,
	register: (cmd, ctx, done) => {
		cmd
			.option("--port <port>")
			.option("--lease <id>")
			.option("--check")
			.action(async (opts) => done(await forward(ctx, opts)));
	},
});
