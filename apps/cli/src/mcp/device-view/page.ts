import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AsyncResult, err, ok } from "@delacour/warden-types/result";
import type { BuildInfo } from "../../update/build-info";

/** Name of the embedded page (`Bun.embeddedFiles` reports it with a content hash: `device-view-<hash>.bin`). */
export const DEVICE_VIEW_BLOB = "device-view.bin";

/** One self-contained page. Function replacers: the bundle is full of `$` that a string replacement would expand. */
export function composePage({ template, css, js }: { template: string; css: string; js: string }): string {
	const script = js.replaceAll("</script", "<\\/script").replaceAll("<!--", "<\\!--");
	return template.replace("/*VIEW_CSS*/", () => css.trim()).replace("/*VIEW_JS*/", () => script.trim());
}

/** The page from the checkout at `sourceDir` (`packages/embed/src/view`). */
export async function buildPage(sourceDir: string): AsyncResult<string> {
	const view = join(sourceDir, "packages", "embed", "src", "view");
	try {
		const built = await Bun.build({
			entrypoints: [join(view, "main.ts")],
			target: "browser",
			format: "esm",
			minify: true,
			throw: false,
		});
		const js = await built.outputs[0]?.text();
		if (!built.success || js === undefined) return err(`the device view did not bundle: ${built.logs.join("; ")}`);
		const read = (file: string) => readFileSync(join(view, file), "utf8");
		return ok(composePage({ template: read("index.html"), css: read("view.css"), js }));
	} catch (error) {
		return err(error);
	}
}

/** Write the page `bun build --compile` embeds. */
export async function writePageBlob(sourceDir: string, outFile: string): AsyncResult<void> {
	const page = await buildPage(sourceDir);
	if (!page.success) return page;
	writeFileSync(outFile, page.data);
	return ok(undefined);
}

/** The page inside the compiled binary. */
export async function loadEmbeddedPage(embedded: readonly Blob[] = Bun.embeddedFiles): AsyncResult<string> {
	const blob = embedded.find(
		(file) => "name" in file && typeof file.name === "string" && /^device-view(-[^.]*)?\.bin$/.test(file.name)
	);
	return blob === undefined ? err("this warden build has no embedded device view; rebuild it") : ok(await blob.text());
}

/** The page for the running warden: embedded in a compiled binary, bundled on the spot when run from source. */
export function devicePage(build: BuildInfo): AsyncResult<string> {
	return build.channel === "dev" ? buildPage(build.sourceDir) : loadEmbeddedPage();
}
