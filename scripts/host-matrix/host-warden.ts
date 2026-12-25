#!/usr/bin/env bun
/**
 * The matrix's host-side `warden`. `host attach` writes a forced command that re-runs the script it was started as,
 * and sshd hands that command a bare env. `attach` bakes its own tool env into the command: this refuses to serve
 * without it, so the matrix fails if that stops. It restores only the matrix's own settings (capacity headroom, no
 * golden, no telemetry) from `$WARDEN_HOME/host-matrix-env.json`, which `run.ts` writes.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { HOST_ENV_FILE, HOST_ENV_MARKER, missingToolEnv, pickHostEnv } from "./host-env";

const cli = join(import.meta.dir, "..", "..", "apps", "cli", "src", "cli.ts");
const args = process.argv.slice(2);

/** Run this script again with the env in place (a child, so warden's own spawns inherit it). */
async function reExec(env: Record<string, string | undefined>): Promise<number> {
	const child = Bun.spawn([process.execPath, import.meta.path, ...args], {
		env,
		stdin: "inherit",
		stdout: "inherit",
		stderr: "inherit",
	});
	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => child.kill(signal));
	return child.exited;
}

if (process.env[HOST_ENV_MARKER] === "1") {
	// non-literal specifiers: the CLI's own tsconfig typechecks it, this workspace only needs these two names
	const src = join(cli, "..");
	const { main } = (await import(cli)) as { main(argv: string[]): Promise<number> };
	const { STDERR, STDOUT } = (await import(join(src, "context.ts"))) as Record<
		"STDERR" | "STDOUT",
		{ drained(): Promise<unknown> }
	>;
	const code = await main(args);
	await Promise.all([STDOUT.drained(), STDERR.drained()]);
	process.exit(code);
}

const file = join(process.env.WARDEN_HOME ?? "", HOST_ENV_FILE);
if (!existsSync(file) || !existsSync(cli)) {
	process.stderr.write(`host-warden: ${existsSync(cli) ? file : cli} is missing\n`);
	process.exit(1);
}
const saved: unknown = JSON.parse(readFileSync(file, "utf8"));
const missing = missingToolEnv(saved, process.env);
if (missing.length > 0) {
	process.stderr.write(`host-warden: host attach did not hand the served warden ${missing.join(", ")}\n`);
	process.exit(1);
}
const restore: unknown = typeof saved === "object" && saved !== null ? Reflect.get(saved, "restore") : undefined;
process.exit(await reExec({ ...process.env, ...pickHostEnv(restore), [HOST_ENV_MARKER]: "1" }));
