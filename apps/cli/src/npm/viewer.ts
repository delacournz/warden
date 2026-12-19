import { err, ok, type Result } from "@delacour/warden-types/result";

/** Targets the `warden-viewer` desktop app ships for (WebKitGTK has no WebRTC, so no linux yet). */
export const VIEWER_TARGETS = ["darwin-arm64", "darwin-x64", "win32-x64"] as const;
export type ViewerTarget = (typeof VIEWER_TARGETS)[number];

/**
 * Where the viewer executable sits inside the extracted `warden-viewer-<target>.tgz`. The release job packs
 * its tarball so these paths resolve from the archive root.
 */
export const VIEWER_BINARY: Record<ViewerTarget, string> = {
	"darwin-arm64": "warden viewer.app/Contents/MacOS/warden-viewer",
	"darwin-x64": "warden viewer.app/Contents/MacOS/warden-viewer",
	"win32-x64": "warden-viewer.exe",
};

/** GitHub release asset for a target: a tarball with the layout of `VIEWER_BINARY`, listed in `SHA256SUMS`. */
export function viewerAsset(target: ViewerTarget): string {
	return `warden-viewer-${target}.tgz`;
}

function isViewerTarget(value: string): value is ViewerTarget {
	return VIEWER_TARGETS.some((target) => target === value);
}

/**
 * WSL (1 or 2): Linux userland on a Windows PC, which can run a Windows `.exe` through interop. `WSL_DISTRO_NAME` /
 * `WSL_INTEROP` are set in a WSL shell; `osrelease` (`/proc/sys/kernel/osrelease`, read by the caller) names
 * `microsoft` on its kernel even when the env was scrubbed (`sudo`, `env -i`).
 */
export function isWsl(platform: string, env: Readonly<Record<string, string | undefined>>, osrelease = ""): boolean {
	if (platform !== "linux") return false;
	if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return true;
	return osrelease.toLowerCase().includes("microsoft");
}

/**
 * `process.platform` + `process.arch` → viewer target, or the reason there is none. Under WSL on x64 the Windows
 * viewer is the target: warden launches `warden-viewer.exe` through interop.
 */
export function viewerTarget(platform: string, arch: string, wsl = false): Result<ViewerTarget> {
	if (wsl && platform === "linux" && arch === "x64") return ok("win32-x64");
	const target = `${platform}-${arch}`;
	if (isViewerTarget(target)) return ok(target);
	if (platform === "linux") {
		return err(
			`warden view isn't available on linux yet (viewer builds: ${VIEWER_TARGETS.join(", ")}; under WSL2 on x64 warden uses the Windows viewer)`
		);
	}
	return err(`warden view isn't available on ${platform}-${arch} yet (viewer builds: ${VIEWER_TARGETS.join(", ")})`);
}
