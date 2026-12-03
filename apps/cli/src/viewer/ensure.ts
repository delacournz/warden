import { wardenHome } from "@delacour/warden-core/store";
import type { AsyncResult } from "@delacour/warden-types/result";
import type { CommandContext } from "../context";
import { VIEWER_BINARY, viewerAsset } from "../npm/viewer";
import { withSpinner } from "../spinner-context";
import { currentBuild } from "../update/build-info";
import { tarExtract } from "../update/fetch-asset";
import type { Fetch } from "../update/npm-registry";
import { fetchViewer, locateViewer } from "./locate";

export type EnsureViewerDeps = { fetch?: Fetch; version?: string };

/**
 * The viewer executable for this Mac / PC: `WARDEN_VIEWER_PATH`, the copy already downloaded, or a download of this
 * warden version's release asset under a spinner. An error (no build for this OS, offline, a dev build with no release)
 * is the caller's cue to show the browser page instead.
 */
export async function ensureViewer(ctx: CommandContext, deps: EnsureViewerDeps = {}): AsyncResult<string> {
	const input = {
		env: ctx.env,
		platform: ctx.os ?? process.platform,
		arch: process.arch,
		version: deps.version ?? currentBuild().version,
		wardenHome: wardenHome(ctx.env),
	};
	const found = locateViewer(input);
	if (found) return { success: true, data: found };
	return withSpinner(ctx, "downloading the warden viewer…", async (sctx, spinner) => {
		const fetched = await fetchViewer({
			...input,
			fetch: deps.fetch ?? ((url) => fetch(url)),
			extract: (target) => tarExtract(sctx.exec, viewerAsset(target), VIEWER_BINARY[target]),
		});
		if (fetched.success) spinner.succeed(`downloaded the warden viewer (${fetched.data.url})`);
		else spinner.fail("viewer download failed");
		return fetched.success ? { success: true as const, data: fetched.data.binary } : fetched;
	});
}
