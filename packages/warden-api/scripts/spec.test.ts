import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { formatSpec, generateSchema, loadSpec, parseSpec, SCHEMA_PATH, SPEC_PATH } from "./spec";

const minimal = { openapi: "3.1.2", info: { title: "t", version: "1" }, paths: { "/a": {} } };
const noFetch = async (): Promise<Response> => {
	throw new Error("the network was used");
};

describe("the committed contract", () => {
	const vendored = readFileSync(SPEC_PATH, "utf8");

	test("src/schema.generated.ts is what the vendored spec generates (else: bun run spec:generate)", async () => {
		const spec = parseSpec(vendored);
		if (!spec.success) throw new Error(spec.error);
		expect(readFileSync(SCHEMA_PATH, "utf8")).toBe(await generateSchema(spec.data));
	});

	test("the vendored spec is laid out as spec:pull writes it", () => {
		const spec = parseSpec(vendored);
		expect(spec.success && formatSpec(spec.data)).toBe(vendored);
	});
});

describe("loadSpec", () => {
	const url = "https://api.test/openapi/cli.json";

	test("reads a file without the network", async () => {
		const r = await loadSpec(SPEC_PATH, noFetch);
		expect(r.success && r.data.openapi).toStartWith("3.");
	});

	test("downloads a URL", async () => {
		const asked: string[] = [];
		const r = await loadSpec(url, async (input) => {
			asked.push(input);
			return Response.json(minimal);
		});
		expect(r).toMatchObject({ success: true, data: minimal });
		expect(asked).toEqual([url]);
	});

	test("a failed download, a missing file and a document that is not a spec are errors", async () => {
		const errorOf = async (source: string, answer: () => Promise<Response> = noFetch) => {
			const r = await loadSpec(source, answer);
			return r.success ? "ok" : r.error;
		};
		expect(await errorOf(url, async () => new Response("nope", { status: 404 }))).toContain("HTTP 404");
		expect(await errorOf(url)).toContain("the network was used");
		expect(await errorOf(url, async () => new Response("<html>"))).toContain("not JSON");
		expect(await errorOf(url, async () => Response.json({ success: false }))).toContain("not an OpenAPI 3 document");
		expect(await errorOf(url, async () => Response.json({ ...minimal, paths: {} }))).toContain("no paths");
		expect(await errorOf(join(import.meta.dir, "missing.json"))).toContain("missing.json");
	});
});
