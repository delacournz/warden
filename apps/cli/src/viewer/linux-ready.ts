import type { Exec } from "@delacour/warden-core/exec";

/** What a Linux desktop needs installed for the app: Tauri draws with the system's WebKitGTK. */
const WEBKIT_HINT = "install WebKitGTK 4.1 (Debian / Ubuntu: libwebkit2gtk-4.1-0, Fedora: webkit2gtk4.1)";

/** `: install …` when `why` is about WebKitGTK, else nothing. */
export function libraryHint(why: string): string {
	return why.includes("libwebkit2gtk") ? `: ${WEBKIT_HINT}` : "";
}

/** Why a Linux shell has nowhere to put a window, before the app is downloaded for it. */
export function noDisplay(env: Readonly<Record<string, string | undefined>>): string | undefined {
	if (env.DISPLAY || env.WAYLAND_DISPLAY) return undefined;
	return "there is no display here (DISPLAY and WAYLAND_DISPLAY are unset): run it from a desktop session";
}

/**
 * The shared libraries the app needs and this distro lacks. Asked up front because the loader's own message goes to
 * the viewer's stderr, which `warden view` does not read.
 */
export async function missingLibraries(exec: Exec, binary: string): Promise<string | undefined> {
	const r = await exec(["ldd", binary], { timeoutMs: 10_000 });
	const missing = [...r.stdout.matchAll(/^\s*(\S+) => not found/gm)].map((m) => m[1]).join(", ");
	return missing === "" ? undefined : `the Warden app needs ${missing}${libraryHint(missing)}`;
}
