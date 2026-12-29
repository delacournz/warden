import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";

const MODULES = readdirSync(import.meta.dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));

test("every module bundles for a browser with nothing from Node, Bun or a UI framework", async () => {
	expect(MODULES).toContain("player.ts");
	for (const file of MODULES) {
		const built = await Bun.build({ entrypoints: [join(import.meta.dir, file)], target: "browser", throw: false });
		expect(built.success, file).toBe(true);
		const code = (await built.outputs[0]?.text()) ?? "";
		expect(code, file).not.toMatch(/\bBun\.|\bprocess\.|\bBuffer\b|\brequire\(|from\s*["'](node:|react|@tauri)/);
	}
});
