import { existsSync } from "node:fs";
import { join } from "node:path";
import { type AsyncResult, ok } from "@delacour/warden-types/result";
import { VIEWER_BINARY, type ViewerTarget, viewerAsset, viewerTarget } from "../npm/viewer";
import { type ExtractAsset, type FetchedAsset, fetchReleaseAsset, releaseBaseUrl } from "../update/fetch-asset";
import type { Fetch } from "../update/npm-registry";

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

export type FetchViewerInput = LocateViewerInput & { fetch: Fetch; extract: (target: ViewerTarget) => ExtractAsset };

/** Download `warden-viewer-<target>.tgz` for this warden version, verify it against `SHA256SUMS`, extract it, and return the executable. */
export async function fetchViewer(input: FetchViewerInput): AsyncResult<FetchedAsset & { binary: string }> {
	const target = viewerTarget(input.platform, input.arch, input.wsl);
	if (!target.success) return target;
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
