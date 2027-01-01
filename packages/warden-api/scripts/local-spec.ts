import { dirname, join } from "node:path";
import { err, ok, type Result } from "@delacour/warden-types/result";

/** Runs git in `cwd` and answers its stdout. */
export type Git = (cwd: string, args: readonly string[]) => Result<string>;

const FOLDER = "warden-monorepo";
const SPEC_FILE = "warden-cli.openapi.json";

export const runGit: Git = (cwd, args) => {
	try {
		const { exitCode, stdout, stderr } = Bun.spawnSync(["git", ...args], { cwd });
		return exitCode === 0 ? ok(stdout.toString()) : err(stderr.toString().trim());
	} catch (e) {
		return err(e);
	}
};

/** `../warden-monorepo` from this repo's main checkout: a worktree may be kept anywhere. */
export function siblingFolder(cwd: string, git: Git): Result<string> {
	const gitDir = git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
	return gitDir.success ? ok(join(dirname(gitDir.data.trim()), "..", FOLDER)) : gitDir;
}

/** The contract in that checkout, committed or not. Found by name, so its place there is free to change. */
export function findSpec(folder: string, git: Git): Result<string> {
	const listed = git(folder, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", `*${SPEC_FILE}`]);
	if (!listed.success) return err(`${folder}: ${listed.error}`);
	const [file, ...more] = listed.data.split("\0").filter((f) => f !== "");
	if (file === undefined) return err(`${folder}: no ${SPEC_FILE} on the branch checked out there`);
	return more.length === 0 ? ok(join(folder, file)) : err(`${folder}: more than one ${SPEC_FILE}`);
}
