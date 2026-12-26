import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { type Exec, execError } from "@delacour/warden-core/exec";
import { err, ok, type Result } from "@delacour/warden-types/result";
import type { ExtractAsset } from "./fetch-asset";
import { checkPlainTarball } from "./tar";

/**
 * What the walk does to file modes. `normalize`: executables `0755`, other files `0644`, whatever the archive carried.
 * `keep`: the archive's modes, less setuid / setgid / sticky and group / other write (`mode & 0755`), so a signed
 * bundle keeps the execute bits it was signed with. Directories become `0755` either way.
 */
export type SealModes = "normalize" | "keep";

/** `label`: what the tree is, in errors (`… links outside the <label>`). */
export type SealOptions = { label: string; modes: SealModes };

/** Where a symlink really leads (every link on the way followed); `undefined` when it leads nowhere. */
function resolved(path: string): string | undefined {
	try {
		return realpathSync(path);
	} catch {
		return undefined;
	}
}

function fileMode(mode: number, modes: SealModes): number {
	if (modes === "keep") return mode & 0o755;
	return (mode & 0o111) !== 0 ? 0o755 : 0o644;
}

/**
 * Walk an extracted tree. A symbolic link is kept only when its target is relative and, with every link on the way
 * followed, ends inside the tree (a framework's `Versions/Current` layout); it is never followed to change a mode. A
 * device, a FIFO or a file with a second hard link is an error. Directories become `0755`, files per `modes`; a mode
 * already right is left alone.
 */
export function sealTree(root: string, { label, modes }: SealOptions): Result<void> {
	const plain = `the ${label} holds only files, directories and links inside it`;
	const top = realpathSync(root);
	const setMode = (path: string, current: number, wanted: number) => {
		if ((current & 0o7777) !== wanted) chmodSync(path, wanted);
	};
	const sealLink = (path: string, shown: string): Result<void> => {
		const target = readlinkSync(path);
		const end = target.startsWith("/") ? undefined : resolved(path);
		const inside = end !== undefined && (end === top || end.startsWith(`${top}${sep}`));
		return inside ? ok(undefined) : err(`${shown} links outside the ${label} (${target})`);
	};
	const seal = (path: string): Result<void> => {
		const shown = relative(root, path);
		const stat = lstatSync(path);
		if (stat.isSymbolicLink()) return sealLink(path, shown);
		if (stat.isDirectory()) {
			setMode(path, stat.mode, 0o755);
			return walk(path);
		}
		if (!stat.isFile()) return err(`${shown} is not a regular file: ${plain}`);
		if (stat.nlink > 1) return err(`${shown} is a hard link: ${plain}`);
		setMode(path, stat.mode, fileMode(stat.mode, modes));
		return ok(undefined);
	};
	const walk = (dir: string): Result<void> => {
		for (const name of readdirSync(dir).sort()) {
			const sealed = seal(join(dir, name));
			if (!sealed.success) return sealed;
		}
		return ok(undefined);
	};
	return walk(root);
}

export type CheckedExtractOptions = SealOptions & {
	exec: Exec;
	/** the tarball's name, prefixed to errors */
	asset: string;
	/** a path inside the archive that must be there */
	required: string;
	/** what to do instead, appended to the error when `required` is not there */
	missingHint?: string;
};

/**
 * `tar -xzf` into a sibling temp dir, check `required` is there, then swap it in for `destDir`, so a failed or
 * partial extract never leaves a half install behind. The archive is read first (`checkPlainTarball`: `tar` only runs
 * on one holding files, directories and links that stay under its own root), and the extracted tree is walked again
 * (`sealTree`) before it is moved into place.
 */
export function checkedTarExtract(options: CheckedExtractOptions): ExtractAsset {
	const { exec, asset, required, label, missingHint } = options;
	return async (tgz, destDir): Promise<Result<void>> => {
		const plain = checkPlainTarball(tgz);
		if (!plain.success) return err(`${asset}: ${plain.error}`);
		mkdirSync(dirname(destDir), { recursive: true });
		const staging = mkdtempSync(join(dirname(destDir), `.${label}-`));
		try {
			const archive = join(staging, `${label}.tgz`);
			const files = join(staging, "files");
			mkdirSync(files);
			writeFileSync(archive, tgz);
			const cmd = ["tar", "-xzf", archive, "-C", files];
			const result = await exec(cmd);
			if (result.exitCode !== 0) return err(execError(cmd, result));
			if (!existsSync(join(files, required))) {
				return err(`${asset} has no ${required}${missingHint === undefined ? "" : `; ${missingHint}`}`);
			}
			const sealed = sealTree(files, options);
			if (!sealed.success) return err(`${asset}: ${sealed.error}`);
			chmodSync(files, 0o755);
			rmSync(destDir, { recursive: true, force: true });
			renameSync(files, destDir);
			return ok(undefined);
		} finally {
			rmSync(staging, { recursive: true, force: true });
		}
	};
}
