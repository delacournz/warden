import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import type { Exec } from "../../exec";
import { readShape } from "./shape";

function shot(width: number, height: number, bytes = 24) {
	const paths: string[] = [];
	const exec: Exec = async (argv) => {
		const path = argv.at(-1) ?? "";
		paths.push(path);
		const png = Buffer.alloc(24);
		png.writeUInt32BE(width, 16);
		png.writeUInt32BE(height, 20);
		writeFileSync(path, png.subarray(0, bytes));
		return { code: 0, stdout: "", stderr: "" };
	};
	return { paths, read: () => readShape({ exec, env: {} }, "UDID-1") };
}

test("the screenshot's size says which way the app draws, and no file stays", async () => {
	const wide = shot(2622, 1206);
	expect(await wide.read()).toBe("landscape");
	const upright = shot(1206, 2622);
	expect(await upright.read()).toBe("portrait");
	const cut = shot(2622, 1206, 10);
	expect(await cut.read()).toBeUndefined();
	for (const path of [...wide.paths, ...upright.paths, ...cut.paths]) expect(existsSync(path)).toBe(false);
});

test("a simulator that gives no picture says nothing", async () => {
	const exec: Exec = async () => ({ code: 1, stdout: "", stderr: "Shutdown" });
	expect(await readShape({ exec, env: {} }, "UDID-1")).toBeUndefined();
});
