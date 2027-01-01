import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { composePage, DEVICE_VIEW_BLOB, loadEmbeddedPage } from "./page";

const CLI = resolve(import.meta.dir, "../../..");

describe("composePage", () => {
	test("script and style go in whole: no `$` pattern, closing tag or comment opener of theirs is read as page", () => {
		const page = composePage({
			template: "<style>/*VIEW_CSS*/</style><script>/*VIEW_JS*/</script>",
			css: "a{b:$&}",
			js: 'x="$1</script><!--"',
		});
		expect(page).toBe('<style>a{b:$&}</style><script>x="$1<\\/script><\\!--"</script>');
	});
});

describe("loadEmbeddedPage", () => {
	const file = (name: string, text: string) => Object.assign(new Blob([text]), { name });

	test("finds the blob under the hashed name a compiled binary gives it", async () => {
		const page = await loadEmbeddedPage([file("e2e-runtime-1a2b.bin", "no"), file("device-view-9f8e.bin", "<html>")]);
		expect(page).toEqual({ success: true, data: "<html>" });
		expect(DEVICE_VIEW_BLOB).toBe("device-view.bin");
	});

	test("a build without it says so", async () => {
		expect((await loadEmbeddedPage([])).success).toBe(false);
	});
});

/** The page the binary embeds, built the way the build does: in a process of its own. */
describe("the built page", () => {
	const out = join(tmpdir(), `warden-device-view-${randomUUID()}.html`);
	let html = "";
	beforeAll(async () => {
		const build = Bun.spawn(["bun", join(CLI, "scripts", "device-view-blob.ts"), resolve(CLI, "../.."), out], {
			stdout: "ignore",
			stderr: "pipe",
		});
		const stderr = await new Response(build.stderr).text();
		expect({ exitCode: await build.exited, stderr }).toEqual({ exitCode: 0, stderr: "" });
		html = readFileSync(out, "utf8");
	}, 30_000);
	afterAll(() => unlinkSync(out));

	/** booleans, not `toMatch`: a failure must not print a quarter of a megabyte */
	const has = (text: string, pattern: RegExp) => pattern.test(text);

	test("is one file that loads nothing: every asset is inline", () => {
		expect(html.startsWith("<!doctype html>") && html.endsWith("</html>\n")).toBe(true);
		expect(has(html, /VIEW_(CSS|JS)/)).toBe(false);
		const script = html.indexOf("<script");
		const markup = html.slice(0, script);
		expect(has(markup, /<(link|img|iframe)\b|@import|url\(|https?:/i)).toBe(false);
		expect(html.slice(script)).toStartWith('<script type="module">');
		expect(html.match(/<\/script/g)).toHaveLength(1);
	});

	test("never writes text as markup, and opens no connection of its own", () => {
		const own = html.slice(html.lastIndexOf("warden-device-view"));
		expect(has(own, /textContent/)).toBe(true);
		expect(has(own, /innerHTML|insertAdjacentHTML|document\.write/)).toBe(false);
		expect(has(own, /new WebSocket|fetch\(|XMLHttpRequest|RTCPeerConnection/)).toBe(false);
	});

	test("every control has a name", () => {
		for (const [button] of html.matchAll(/<button\b[^>]*>/g)) {
			if (!button.includes('id="action"')) expect(button).toMatch(/aria-label="[^"]+"/);
		}
	});

	test("stays small enough to hand over in one resource read", () => {
		expect(html.length).toBeLessThan(400_000);
	});
});
