import type { UiDevice } from "../agent-ui/device";
import type { CommandContext } from "../context";
import { envForOwner, type RequestOwner } from "./request-owner";
import type { UiRun } from "./ui-tools";

/**
 * `warden ui <argv…>` run inside `warden mcp`'s own process: the same command `warden ui` registers, on a copy of
 * the server's context whose stdout is captured (the protocol owns the real stdout) and whose stderr is dropped
 * (the `--json` envelope carries every error). The copy's env (and cwd, when the host sends one) is the calling
 * session's, so the lease owner is that session. No telemetry: one MCP tool call is not a CLI invocation. `onDevice`
 * hears which device each call resolved to, for whom, and whether the call took its lease.
 */
export function runUiInProcess(
	base: CommandContext,
	onDevice?: (device: UiDevice, owner: RequestOwner) => void
): UiRun {
	return async (argv, owner) => {
		const [{ createUiCommand }, { defaultUiDeps }] = await Promise.all([
			import("../commands/ui"),
			import("../agent-ui/driver"),
		]);
		const lines: string[] = [];
		const { tracker: _tracker, failure: _failure, ...rest } = base;
		const ctx: CommandContext = {
			...rest,
			argv,
			env: envForOwner(base.env, owner),
			...(owner.kind === "session" && owner.cwd !== undefined ? { cwd: owner.cwd } : {}),
			out: (line) => lines.push(line),
			err: () => undefined,
		};
		const exitCode = await createUiCommand({
			...defaultUiDeps,
			onDevice: (device) => onDevice?.(device, owner),
		}).run(ctx);
		return { exitCode, stdout: lines.join("\n") };
	};
}
