import { existsSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Exec } from "@delacour/warden-core/exec";
import { type AsyncResult, err, ok } from "@delacour/warden-types/result";
import { VIEWER_BINARY, type ViewerTarget, viewerAsset, viewerTarget } from "../npm/viewer";
import { checkedTarExtract } from "../update/checked-extract";
import { checkDownloadUrl } from "../update/download-url";
import { type ExtractAsset, type FetchedAsset, fetchReleaseAsset, releaseBaseUrl } from "../update/fetch-asset";
import type { Fetch } from "../update/npm-registry";
import { compareVersions } from "../update/version";

export type LocateViewerInput = {
	env: Readonly<Record<string, string | undefined>>;
	platform: string;
	arch: string;
	version: string;
	wardenHome: string;
	/** running under WSL: the Windows viewer (`win32-x64`) is the target */
	wsl?: boolean;
	/** replaces `$WARDEN_HOME/viewer` (under WSL: a folder on the Windows drive, see `ensure.ts`) */
	viewerRoot?: string;
};

/** `$WARDEN_HOME/viewer/<version>`: where `fetchViewer` extracts the release tarball. */
export function viewerHomeDir(home: string, version: string): string {
	return join(home, "viewer", version);
}

/** `<viewerRoot>/<version>`, else `$WARDEN_HOME/viewer/<version>`. */
export function viewerDir(input: Pick<LocateViewerInput, "wardenHome" | "version" | "viewerRoot">): string {
	return input.viewerRoot ? join(input.viewerRoot, input.version) : viewerHomeDir(input.wardenHome, input.version);
}

/** The viewer executable: `WARDEN_VIEWER_PATH` (development) first, then the downloaded copy. `undefined` = not installed. */
export function locateViewer(input: LocateViewerInput): string | undefined {
	const override = input.env.WARDEN_VIEWER_PATH;
	if (override) return override;
	const target = viewerTarget(input.platform, input.arch, input.wsl);
	if (!target.success) return undefined;
	const binary = join(viewerDir(input), VIEWER_BINARY[target.data]);
	return existsSync(binary) ? binary : undefined;
}

/** The newest downloaded viewer that has its executable and is not older than `input.version`. `undefined` = none. */
export function newestViewer(input: LocateViewerInput): { binary: string; version: string } | undefined {
	const root = dirname(viewerDir(input));
	const versions = existsSync(root) ? readdirSync(root) : [];
	for (const version of versions.sort((a, b) => compareVersions(b, a))) {
		if (compareVersions(version, input.version) < 0) return undefined;
		const binary = locateViewer({ ...input, version });
		if (binary !== undefined) return { binary, version };
	}
	return undefined;
}

export type FetchViewerInput = LocateViewerInput & { fetch: Fetch; extract: (target: ViewerTarget) => ExtractAsset };

/**
 * Download `warden-viewer-<target>.tgz` for this warden version, verify it against `SHA256SUMS`, extract it, and
 * return the executable. A `WARDEN_VIEWER_URL` override is held to `checkDownloadUrl` before anything is fetched.
 */
export async function fetchViewer(input: FetchViewerInput): AsyncResult<FetchedAsset & { binary: string }> {
	const target = viewerTarget(input.platform, input.arch, input.wsl);
	if (!target.success) return target;
	if (input.env.WARDEN_VIEWER_URL) {
		const checked = checkDownloadUrl(input.env.WARDEN_VIEWER_URL, "WARDEN_VIEWER_URL");
		if (!checked.success) return checked;
	}
	const fetched = await fetchReleaseAsset({
		fetch: input.fetch,
		extract: input.extract(target.data),
		base: releaseBaseUrl(input.env, "WARDEN_VIEWER_URL", input.version),
		asset: viewerAsset(target.data),
		dir: viewerDir(input),
	});
	if (!fetched.success) return fetched;
	return ok({ ...fetched.data, binary: join(fetched.data.dir, VIEWER_BINARY[target.data]) });
}

/**
 * For a release whose viewer tarball has no executable (a from-source warden downloads its version's release, which
 * can be older than the viewer it expects).
 */
function buildItHint(target: ViewerTarget): string {
	const built = `apps/desktop/src-tauri/target/release/${basename(VIEWER_BINARY[target])}`;
	const build = "`bun run --cwd apps/desktop tauri:build -- --no-bundle`";
	// the Windows viewer also serves WSL, where that command would build a Linux binary
	if (target === "win32-x64") {
		return `set WARDEN_VIEWER_PATH to a viewer built on Windows, not in a WSL shell (there it builds for Linux): ${build} in a warden checkout, then ${built} (from WSL: its /mnt/<drive>/… path)`;
	}
	return `set WARDEN_VIEWER_PATH to a viewer built in a warden checkout: ${build}, then ${built}`;
}

/**
 * Unpack a viewer tarball (`checkedTarExtract`): read through before `tar` runs, walked after, then moved into place.
 * Modes are kept as packed (less setuid / setgid / sticky and group / other write), so a signed `.app` keeps the
 * execute bits it was signed with. A filesystem error (a Windows drive under WSL refusing a `chmod`) is returned, not
 * thrown, so `warden view` can say why.
 */
export function tarExtractViewer(exec: Exec, target: ViewerTarget): ExtractAsset {
	const asset = viewerAsset(target);
	const extract = checkedTarExtract({
		exec,
		asset,
		required: VIEWER_BINARY[target],
		missingHint: buildItHint(target),
		label: "viewer",
		modes: "keep",
	});
	return async (tgz, destDir) => {
		try {
			return await extract(tgz, destDir);
		} catch (error) {
			return err(`${asset}: ${error instanceof Error ? error.message : String(error)}`);
		}
	};
}
