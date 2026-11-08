import { ensureWardenCa, rotateWardenCa, wardenCaPin } from "@delacour/warden-core/netproxy/ca";
import { wardenHome } from "@delacour/warden-core/store";
import { type Command, defineCommand } from "../command";
import type { CommandContext } from "../context";
import { emit, reportError } from "../output";

type JsonOpt = { json?: true };

/** Run `action`, reporting a failure (no write access, a broken key file) as `warden ca` error, exit 1. */
async function guarded(ctx: CommandContext, action: () => Promise<number>): Promise<number> {
	try {
		return await action();
	} catch (error) {
		reportError(ctx, "ca", error instanceof Error ? error.message : String(error));
		return 1;
	}
}

/**
 * `warden ca`: the machine's warden CA, which the lease proxy signs decrypted hosts' certificates with. It lives in
 * `<warden home>/ca` (key 0600, never leaves the machine) and is created on first use.
 */
export function createCaCommand(): Command {
	return defineCommand({
		name: "ca",
		group: "Devices",
		summary: "the warden CA that signs decrypted hosts' certificates: path | pin | ensure | rotate",
		register: (cmd, ctx, done) => {
			const home = () => wardenHome(ctx.env);
			cmd
				.command("path")
				.description("print the CA certificate path (PEM), creating the CA if there is none")
				.option("--json", "machine-readable output: { dir, certPath, keyPath }")
				.action(async (o: JsonOpt) =>
					done(
						await guarded(ctx, async () => {
							const paths = await ensureWardenCa({ home: home() });
							emit(ctx, o.json === true, paths, paths.certPath);
							return 0;
						})
					)
				);
			cmd
				.command("pin")
				.description(
					"print the CA's public-key pin: base64 SHA-256 of its DER SubjectPublicKeyInfo (HPKP / nitro-fetch format)"
				)
				.option("--json", "machine-readable output: { pin }")
				.action(async (o: JsonOpt) =>
					done(
						await guarded(ctx, async () => {
							const pin = await wardenCaPin({ home: home() });
							emit(ctx, o.json === true, { pin }, pin);
							return 0;
						})
					)
				);
			cmd
				.command("ensure")
				.description("create the CA if there is none (idempotent) and print its paths")
				.option("--json", "machine-readable output: { dir, certPath, keyPath }")
				.action(async (o: JsonOpt) =>
					done(
						await guarded(ctx, async () => {
							const paths = await ensureWardenCa({ home: home() });
							emit(ctx, o.json === true, paths, `${paths.certPath}\n${paths.keyPath}`);
							return 0;
						})
					)
				);
			cmd
				.command("rotate")
				.description("replace the CA with a new one: devices must trust the new certificate and apps re-pin")
				.option("--json", "machine-readable output: { dir, certPath, keyPath, pin }")
				.action(async (o: JsonOpt) =>
					done(
						await guarded(ctx, async () => {
							const paths = await rotateWardenCa({ home: home() });
							const pin = await wardenCaPin({ home: home() });
							emit(ctx, o.json === true, { ...paths, pin }, `${paths.certPath}\npin ${pin}`);
							return 0;
						})
					)
				);
		},
	});
}

export const caCommand: Command = createCaCommand();
