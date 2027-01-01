import { cp, mkdir } from "node:fs/promises";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");

/** Writes the folder Orca loads: the manifest, one worker file and the panel, with nothing left to install. */
export async function buildPlugin(outdir: string): Promise<void> {
	await mkdir(outdir, { recursive: true });
	const bundle = (entry: string, name: string, target: "node" | "browser") =>
		Bun.build({ entrypoints: [join(ROOT, entry)], outdir, naming: name, target, format: "esm" });
	const copy = (from: string, name: string) => cp(join(ROOT, from), join(outdir, name));
	await Promise.all([
		bundle("src/worker/main.ts", "worker.mjs", "node"),
		bundle("src/panel/main.ts", "panel.js", "browser"),
		copy("orca-plugin.json", "orca-plugin.json"),
		copy("src/panel/panel.html", "panel.html"),
		copy("src/panel/panel.css", "panel.css"),
		copy("src/panel/live/live.css", "live.css"),
	]);
}

if (import.meta.main) {
	const outdir = join(ROOT, "dist/plugin");
	await buildPlugin(outdir);
	console.log(outdir);
}
