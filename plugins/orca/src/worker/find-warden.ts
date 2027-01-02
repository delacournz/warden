import { delimiter, join } from "node:path";
import { type AsyncResult, ok } from "@delacour/warden-types/result";
import { z } from "zod";
import { type Exec, withDirOf } from "../exec";

export type Warden = { argv: readonly string[]; version: string };

export type FindWardenDeps = {
	env: Record<string, string | undefined>;
	exec: Exec;
	isFile: (path: string) => boolean;
	readFile: (path: string) => string | undefined;
	/** The `wardenPath` setting; empty when unset. */
	configured: string;
};

const PROBE_TIMEOUT_MS = 10_000;
const versionSchema = z.object({ version: z.string() });
const desktopSchema = z.object({ cli: z.array(z.string()).min(1) });

function readAs<T>(schema: z.ZodType<T>, text: string | undefined): T | undefined {
	try {
		return schema.safeParse(JSON.parse(text ?? "")).data;
	} catch {
		return undefined;
	}
}

/** A login shell may print a banner first, so the path is the last absolute line. */
async function fromLoginShell({ env, exec }: FindWardenDeps): Promise<string | undefined> {
	const argv = [env.SHELL || "/bin/zsh", "-lc", "command -v warden"];
	const { code, stdout } = await exec(argv, { env, timeoutMs: PROBE_TIMEOUT_MS });
	if (code !== 0) return undefined;
	return stdout
		.split("\n")
		.map((line) => line.trim())
		.findLast((line) => line.startsWith("/"));
}

/** What the desktop app recorded. It can point at a checkout that is gone, so every path in it has to exist. */
function fromDesktopRecord({ env, isFile, readFile }: FindWardenDeps): readonly string[] | undefined {
	const cli = readAs(desktopSchema, readFile(join(env.HOME ?? "", ".warden/desktop.json")))?.cli;
	return cli?.every((path) => !path.startsWith("/") || isFile(path)) ? cli : undefined;
}

/** Finds a warden that runs: the setting, `PATH`, the login shell, install folders, then the desktop app's record. */
export async function findWarden(deps: FindWardenDeps): AsyncResult<Warden> {
	const { env, exec, isFile, configured } = deps;

	const probe = async (argv: readonly string[]): Promise<Warden | undefined> => {
		const options = { env: withDirOf(env, argv[0]), timeoutMs: PROBE_TIMEOUT_MS };
		const run = await exec([...argv, "version", "--json"], options);
		const version = run.code === 0 ? readAs(versionSchema, run.stdout)?.version : undefined;
		return version ? { argv, version } : undefined;
	};
	const probeFile = async (path: string | undefined) => (path && isFile(path) ? probe([path]) : undefined);

	if (configured) {
		const found = await probeFile(configured);
		return found ? ok(found) : { success: false, error: `${configured} (the warden path setting) does not run` };
	}

	const onPath = (env.PATH ?? "").split(delimiter).filter(Boolean);
	for (const dir of onPath) {
		const found = await probeFile(join(dir, "warden"));
		if (found) return ok(found);
	}
	const inShell = await probeFile(await fromLoginShell(deps));
	if (inShell) return ok(inShell);
	for (const dir of [join(env.HOME ?? "", ".bun/bin"), "/opt/homebrew/bin", "/usr/local/bin"]) {
		const found = await probeFile(join(dir, "warden"));
		if (found) return ok(found);
	}
	const recorded = fromDesktopRecord(deps);
	const desktop = recorded && (await probe(recorded));
	return desktop ? ok(desktop) : { success: false, error: "warden was not found" };
}
