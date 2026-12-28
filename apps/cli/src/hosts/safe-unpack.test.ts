import { afterEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { err, ok } from "@delacour/warden-types/result";
import { type SafeUnpackOptions, safeUnpack, TarInspector } from "./safe-unpack";
import { streamOf, type TarEntry, tarOf } from "./safe-unpack.testing";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
	const d = mkdtempSync(join(tmpdir(), "warden-unpack-"));
	dirs.push(d);
	return d;
}

const APP: TarEntry[] = [
	{ type: "dir", name: "Example.app/" },
	{ type: "file", name: "Example.app/Example", body: "binary", mode: 0o755 },
	{ type: "file", name: "Example.app/Info.plist", body: "<plist/>" },
	{ type: "dir", name: "Example.app/Frameworks/" },
	{ type: "file", name: "Example.app/Frameworks/x.txt", body: "x" },
];

type Run = { parent: string; final: string; result: Awaited<ReturnType<typeof safeUnpack>> };

async function run(entries: readonly TarEntry[] | Uint8Array, opts: Partial<SafeUnpackOptions> = {}): Promise<Run> {
	const parent = tmp();
	const final = join(parent, "store", "Example.app");
	const bytes = entries instanceof Uint8Array ? entries : tarOf(entries);
	const result = await safeUnpack(streamOf(bytes), {
		scratchDir: parent,
		final,
		expectName: "Example.app",
		maxBytes: 1 << 20,
		maxEntries: 100,
		...opts,
	});
	return { parent, final, result };
}

/** Refused, and the parent dir holds nothing (no scratch dir, no partial output, no final). */
function expectRefusedClean(r: Run, why: string): void {
	expect(r.result.success).toBe(false);
	if (!r.result.success) expect(r.result.error).toContain(why);
	expect(readdirSync(r.parent)).toEqual([]);
}

describe("safeUnpack", () => {
	test("a plain tree lands at final, exec bit kept", async () => {
		const r = await run(APP);
		expect(r.result).toEqual(ok(r.final));
		expect(readFileSync(join(r.final, "Example"), "utf8")).toBe("binary");
		expect(lstatSync(join(r.final, "Example")).mode & 0o111).not.toBe(0);
		expect(readdirSync(r.parent)).toEqual(["store"]);
	});

	test("a single file (an .apk) lands too", async () => {
		const r = await run([{ type: "file", name: "app.apk", body: "apk" }], { expectName: "app.apk" });
		expect(r.result.success).toBe(true);
		if (r.result.success) expect(readFileSync(r.result.data, "utf8")).toBe("apk");
	});

	test("an existing final is kept, not replaced", async () => {
		const parent = tmp();
		const final = join(parent, "store", "Example.app");
		mkdirSync(final, { recursive: true });
		writeFileSync(join(final, "marker"), "old");
		const result = await safeUnpack(streamOf(tarOf(APP)), {
			scratchDir: parent,
			final,
			expectName: "Example.app",
			maxBytes: 1 << 20,
			maxEntries: 100,
		});
		expect(result).toEqual(ok(final));
		expect(readFileSync(join(final, "marker"), "utf8")).toBe("old");
		expect(readdirSync(parent)).toEqual(["store"]);
	});

	const refusals: { what: string; entries: TarEntry[]; why: string }[] = [
		{
			what: "a symlink entry",
			entries: [...APP, { type: "symlink", name: "Example.app/key", target: "/etc/hosts" }],
			why: "link",
		},
		{
			what: "a hardlink entry",
			entries: [...APP, { type: "hardlink", name: "Example.app/key", target: "Example.app/Example" }],
			why: "link",
		},
		{ what: "a fifo", entries: [...APP, { type: "fifo", name: "Example.app/pipe" }], why: "special" },
		{ what: "an absolute path", entries: [...APP, { type: "file", name: "/tmp/evil", body: "x" }], why: "absolute" },
		{
			what: "a .. segment",
			entries: [...APP, { type: "file", name: "Example.app/../../evil", body: "x" }],
			why: "..",
		},
		{ what: "another top-level name", entries: [{ type: "file", name: "Other.app", body: "x" }], why: "Example.app" },
		{
			what: "a second top-level entry",
			entries: [...APP, { type: "file", name: "sibling", body: "x" }],
			why: "Example.app",
		},
		{
			what: "a pax path that climbs out",
			entries: [
				...APP,
				{ type: "pax", records: { path: "../evil" } },
				{ type: "file", name: "Example.app/ok", body: "x" },
			],
			why: "..",
		},
		{
			what: "a pax link target",
			entries: [
				...APP,
				{ type: "pax", records: { linkpath: "/etc/hosts" } },
				{ type: "file", name: "Example.app/ok", body: "x" },
			],
			why: "link",
		},
		{
			what: "a long name that climbs out",
			entries: [
				...APP,
				{ type: "longname", name: `Example.app/${"x".repeat(120)}/../../../evil` },
				{ type: "file", name: "placeholder", body: "x" },
			],
			why: "..",
		},
		{
			what: "a long name that climbs out, hidden behind a pax path",
			entries: [
				...APP,
				{ type: "longname", name: "../evil" },
				{ type: "pax", records: { path: "Example.app/ok" } },
				{ type: "file", name: "placeholder", body: "x" },
			],
			why: "..",
		},
		{
			what: "a directory header with data",
			entries: [...APP, { type: "dir", name: "Example.app/d/", body: "x".repeat(600) }],
			why: "directory",
		},
		{
			what: "a file whose name ends in a slash (a tar that reads it as a directory reads its data as headers)",
			entries: [
				...APP,
				{
					type: "file",
					name: "Example.app/d/",
					body: new TextDecoder("latin1").decode(
						tarOf([{ type: "symlink", name: "Example.app/evil", target: "/etc" }]).subarray(0, 512)
					),
				},
			],
			why: "ends in a slash",
		},
		{
			what: "a long name ending in a slash on a file",
			entries: [...APP, { type: "longname", name: "Example.app/d/" }, { type: "file", name: "x", body: "data" }],
			why: "ends in a slash",
		},
		{
			what: "a magic that is neither ustar nor GNU (tars disagree on whether its prefix counts)",
			entries: [...APP, { type: "file", name: "evil", body: "x", magic: "ustarX", prefix: "Example.app/../.." }],
			why: "not a tar archive",
		},
		{
			what: "a ustar prefix that climbs out",
			entries: [...APP, { type: "file", name: "evil", body: "x", prefix: "Example.app/../.." }],
			why: "..",
		},
	];

	test("a GNU-format header's prefix bytes are not part of its name", async () => {
		const r = await run([...APP, { type: "file", name: "Example.app/ok", body: "x", magic: "ustar  \0", prefix: "1" }]);
		expect(r.result).toEqual(ok(r.final));
		expect(readFileSync(join(r.final, "ok"), "utf8")).toBe("x");
	});

	for (const { what, entries, why } of refusals) {
		test(`refused, nothing left: ${what}`, async () => {
			expectRefusedClean(await run(entries), why);
		});
	}

	describe("pax records are read by byte length, as tar reads them", () => {
		const inspect = (entries: TarEntry[]): (() => void) => {
			const inspector = new TarInspector({ expectName: "Example.app", maxBytes: 1 << 20, maxEntries: 100 });
			return () => inspector.push(tarOf(entries));
		};

		test("a multi-byte record does not hide the path record after it", async () => {
			const entries: TarEntry[] = [
				...APP,
				{ type: "pax", records: { comment: "é".repeat(40), path: "Other.app/evil" } },
				{ type: "file", name: "Example.app/ok", body: "x" },
			];
			expect(inspect(entries)).toThrow("the archive holds Other.app, not Example.app");
			expectRefusedClean(await run(entries), "Other.app");
		});

		test("the path after a multi-byte record is the one tar extracts", async () => {
			const r = await run([
				...APP,
				{ type: "pax", records: { comment: "é".repeat(40), path: "Example.app/renamed" } },
				{ type: "file", name: "Example.app/ok", body: "x" },
			]);
			expect(r.result).toEqual(ok(r.final));
			expect(readFileSync(join(r.final, "renamed"), "utf8")).toBe("x");
		});

		test("several binary xattrs with multi-byte values are not refused", async () => {
			const r = await run([
				...APP,
				{
					type: "pax",
					records: {
						"SCHILY.xattr.com.apple.provenance": new Uint8Array([0x01, 0x02, 0xc3, 0xa9, 0xe2, 0x82, 0xac, 0xff]),
						"SCHILY.xattr.com.apple.quarantine": new Uint8Array([0xf0, 0x9f, 0x98, 0x80, 0x00, 0x80]),
						"SCHILY.xattr.user.note": "ünïcödé",
					},
				},
				{ type: "file", name: "Example.app/ok", body: "x" },
			]);
			expect(r.result).toEqual(ok(r.final));
			expect(readFileSync(join(r.final, "ok"), "utf8")).toBe("x");
		});
	});

	test("an archive over the byte cap fails without leaving files", async () => {
		const big = [...APP, { type: "file" as const, name: "Example.app/big", body: "z".repeat(64 * 1024) }];
		expect((await run(big, { maxBytes: 128 * 1024 })).result.success).toBe(true);
		expectRefusedClean(await run(big, { maxBytes: 32 * 1024 }), "bytes");
	});

	test("one entry over the entry cap fails without leaving files", async () => {
		expect((await run(APP, { maxEntries: APP.length })).result.success).toBe(true);
		expectRefusedClean(await run(APP, { maxEntries: APP.length - 1 }), "entries");
	});

	test("a compressed archive is refused (its unpacked size is not bounded by the stream)", async () => {
		expectRefusedClean(await run(gzipSync(tarOf(APP))), "tar");
	});

	test("a truncated archive is refused", async () => {
		const bytes = tarOf(APP);
		expectRefusedClean(await run(bytes.slice(0, 1024 + 100)), "");
	});

	test("a failed verify leaves nothing and never moves the tree into place", async () => {
		const r = await run(APP, { verify: async () => err("does not match") });
		expectRefusedClean(r, "does not match");
		expect(existsSync(r.final)).toBe(false);
	});

	test("verify sees the unpacked tree before it is moved", async () => {
		let seen = "";
		const r = await run(APP, {
			verify: async (path) => {
				seen = readFileSync(join(path, "Example"), "utf8");
				return ok(undefined);
			},
		});
		expect(seen).toBe("binary");
		expect(r.result).toEqual(ok(r.final));
	});
});
