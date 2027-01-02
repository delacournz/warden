import { describe, expect, test } from "bun:test";
import { libraryHint, missingLibraries, noDisplay } from "./linux-ready";

describe("noDisplay", () => {
	test("X11 or Wayland is a display; neither (ssh, a server) says so", () => {
		expect(noDisplay({ DISPLAY: ":0" })).toBeUndefined();
		expect(noDisplay({ WAYLAND_DISPLAY: "wayland-0" })).toBeUndefined();
		expect(noDisplay({ DISPLAY: "" })).toContain("no display here");
	});
});

describe("missingLibraries", () => {
	const ldd =
		(stdout: string, exitCode = 0) =>
		async (cmd: readonly string[]) => {
			expect(cmd).toEqual(["ldd", "/v/warden-viewer"]);
			return { exitCode, stdout, stderr: "" };
		};

	test("names each library the loader can't find, with the packages to install", async () => {
		const said = await missingLibraries(
			ldd(
				"\tlibgtk-3.so.0 => /usr/lib/libgtk-3.so.0 (0x1)\n\tlibwebkit2gtk-4.1.so.0 => not found\n\tlibxdo.so.3 => not found\n"
			),
			"/v/warden-viewer"
		);
		expect(said).toContain("libwebkit2gtk-4.1.so.0, libxdo.so.3");
		expect(said).toContain("libwebkit2gtk-4.1-0");
	});

	test("nothing missing, or no ldd to ask, lets the app try", async () => {
		expect(await missingLibraries(ldd("\tlibc.so.6 => /lib/libc.so.6 (0x1)\n"), "/v/warden-viewer")).toBeUndefined();
		expect(await missingLibraries(ldd("", 127), "/v/warden-viewer")).toBeUndefined();
	});
});

test("libraryHint only speaks up about WebKitGTK", () => {
	expect(libraryHint("libwebkit2gtk-4.1.so.0: cannot open")).toContain("webkit2gtk4.1");
	expect(libraryHint("boom")).toBe("");
});
