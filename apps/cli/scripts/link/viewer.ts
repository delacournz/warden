/** How `cli:link:viewer` builds the desktop app, and where Tauri leaves its executable. */

import { join } from "node:path";
import { VIEWER_BINARY } from "../../src/npm/viewer";

export type ViewerProfile = "debug" | "release";

export type ViewerBuild = { cwd: string; cmd: string[]; binary: string };

/** The macOS app bundle of `apps/desktop`. */
export function viewerBuild(repoRoot: string, profile: ViewerProfile): ViewerBuild {
	const cwd = join(repoRoot, "apps", "desktop");
	const flags = profile === "debug" ? ["--debug", "--bundles", "app"] : ["--bundles", "app"];
	return {
		cwd,
		cmd: ["bun", "run", "tauri:build", "--", ...flags],
		binary: join(cwd, "src-tauri", "target", profile, "bundle", "macos", VIEWER_BINARY["darwin-arm64"]),
	};
}
