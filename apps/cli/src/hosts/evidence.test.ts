import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HOST_OWNER_ENV } from "@delacour/warden-core/hosts/registry";
import { wardenHome } from "@delacour/warden-core/store";
import type { Owner } from "@delacour/warden-core/types";
import { type TestContext, testContext } from "../testing";
import { packPerfSession, perfSendRefusal, unpackInto } from "./evidence";
import { streamOf, type TarEntry, tarOf } from "./safe-unpack.testing";

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const ctx of ctxs.splice(0)) ctx.cleanup();
});

const ID = "20261104-101500-abc123";
const HOST_OWNER: Owner = { kind: "host", machineId: "m1", user: "me" };

function host(): TestContext {
	const ctx = testContext([]);
	ctx.env[HOST_OWNER_ENV] = JSON.stringify({ machineId: "m1", user: "me" });
	ctxs.push(ctx);
	const dir = join(wardenHome(ctx.env), "perf", ID);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "session.json"), JSON.stringify({ id: ID, device: { udid: "U1", platform: "ios" } }));
	writeFileSync(join(dir, "report.md"), "# report\n");
	return ctx;
}

describe("perfSendRefusal", () => {
	test("a session on a device the caller holds a lease on is sent; anything else is refused", () => {
		const ctx = host();
		expect(perfSendRefusal(ctx, ID)).toContain("no lease of yours on U1");
		ctx.db.insertLease(
			{ resource: { kind: "device", platform: "ios", id: "U1", name: "iPhone" }, owner: HOST_OWNER, ttlMs: 90_000 },
			0
		);
		expect(perfSendRefusal(ctx, ID)).toBeUndefined();
		expect(perfSendRefusal(ctx, "../../etc")).toContain("not a perf session id");
		expect(perfSendRefusal(ctx, "20261104-101500-ffffff")).toContain("no perf session");
	});
});

describe("packPerfSession → unpackInto", () => {
	test("the session's directory arrives whole under the target", async () => {
		const ctx = host();
		const laptop = testContext([]);
		ctxs.push(laptop);
		const out = join(laptop.cwd, "evidence");
		const tar = packPerfSession(ctx, ID);
		const r = await unpackInto(out, ID, tar);
		if (!r.success) throw new Error(r.error);
		expect(readFileSync(join(out, ID, "report.md"), "utf8")).toBe("# report\n");
		expect(existsSync(join(out, ID, "session.json"))).toBe(true);
	});

	test("a tar whose one entry is not the asked-for session leaves its namesake alone", async () => {
		const laptop = testContext([]);
		ctxs.push(laptop);
		const out = join(laptop.cwd, "evidence");
		const sibling = join(out, "keep");
		mkdirSync(sibling, { recursive: true });
		writeFileSync(join(sibling, "precious.txt"), "mine\n");
		const fakeRoot = join(laptop.cwd, "fake");
		mkdirSync(join(fakeRoot, "keep"), { recursive: true });
		writeFileSync(join(fakeRoot, "keep", "evil.txt"), "x\n");
		// no `._keep` entry ahead of `keep` for the extended attributes macOS may set
		const env = { ...process.env, COPYFILE_DISABLE: "1" };
		const tar = Bun.spawn(["tar", "-c", "-f", "-", "-C", fakeRoot, "keep"], { stdout: "pipe", env }).stdout;
		const r = await unpackInto(out, ID, tar);
		expect(!r.success && r.error).toContain(`the archive holds keep, not ${ID}`);
		expect(readFileSync(join(sibling, "precious.txt"), "utf8")).toBe("mine\n");
		expect(existsSync(join(sibling, "evil.txt"))).toBe(false);
	});

	test("a session entry that is not a directory is refused", async () => {
		const laptop = testContext([]);
		ctxs.push(laptop);
		const out = join(laptop.cwd, "evidence");
		const fakeRoot = join(laptop.cwd, "fake");
		mkdirSync(fakeRoot, { recursive: true });
		symlinkSync("/etc", join(fakeRoot, ID));
		const tar = Bun.spawn(["tar", "-c", "-f", "-", "-C", fakeRoot, ID], { stdout: "pipe" }).stdout;
		const r = await unpackInto(out, ID, tar);
		expect(!r.success && r.error).toContain("a link in the archive");
		expect(existsSync(join(out, ID))).toBe(false);
	});

	test("a session entry that is a plain file is refused", async () => {
		const laptop = testContext([]);
		ctxs.push(laptop);
		const out = join(laptop.cwd, "evidence");
		const r = await unpackInto(out, ID, streamOf(tarOf([{ type: "file", name: ID, body: "x" }])));
		expect(!r.success && r.error).toContain("not a directory");
		expect(readdirSync(out)).toEqual([]);
	});

	const session: TarEntry[] = [
		{ type: "dir", name: `${ID}/` },
		{ type: "file", name: `${ID}/session.json`, body: "{}" },
	];
	const refused: [string, TarEntry, string][] = [
		["a symlink", { type: "symlink", name: `${ID}/report.md`, target: "/etc/hosts" }, "a link in the archive"],
		["a linked directory", { type: "symlink", name: `${ID}/native`, target: "/etc" }, "a link in the archive"],
		["a hard link", { type: "hardlink", name: `${ID}/x`, target: `${ID}/session.json` }, "a link in the archive"],
		["a FIFO", { type: "fifo", name: `${ID}/pipe` }, "a special file"],
	];
	test.each(refused)("a session that holds %s is refused, and an earlier copy stays", async (_what, entry, why) => {
		const laptop = testContext([]);
		ctxs.push(laptop);
		const out = join(laptop.cwd, "evidence");
		mkdirSync(join(out, ID), { recursive: true });
		writeFileSync(join(out, ID, "report.md"), "earlier\n");
		const r = await unpackInto(out, ID, streamOf(tarOf([...session, entry])));
		expect(!r.success && r.error).toContain(why);
		expect(readdirSync(out)).toEqual([ID]);
		expect(readdirSync(join(out, ID))).toEqual(["report.md"]);
		expect(readFileSync(join(out, ID, "report.md"), "utf8")).toBe("earlier\n");
	});

	test("a tar over the byte cap is refused as it streams and leaves nothing", async () => {
		const laptop = testContext([]);
		ctxs.push(laptop);
		const out = join(laptop.cwd, "evidence");
		let pulled = 0;
		const more = (n: number) => tarOf([{ type: "file", name: `${ID}/f${n}`, body: "x".repeat(4096) }]).slice(0, -1024);
		const endless = new ReadableStream<Uint8Array>({
			pull(controller) {
				pulled += 1;
				controller.enqueue(pulled === 1 ? tarOf(session).slice(0, -1024) : more(pulled));
			},
		});
		const r = await unpackInto(out, ID, endless, { maxBytes: 64 * 1024, maxEntries: 100 });
		expect(!r.success && r.error).toContain("over 65536 bytes");
		expect(pulled).toBeLessThan(40);
		expect(readdirSync(out)).toEqual([]);
	});

	test("a tar over the entry cap is refused", async () => {
		const laptop = testContext([]);
		ctxs.push(laptop);
		const out = join(laptop.cwd, "evidence");
		const many: TarEntry[] = Array.from({ length: 5 }, (_, i) => ({ type: "file", name: `${ID}/f${i}`, body: "" }));
		const r = await unpackInto(out, ID, streamOf(tarOf([...session, ...many])), { maxBytes: 1 << 20, maxEntries: 4 });
		expect(!r.success && r.error).toContain("over 4 entries");
		expect(readdirSync(out)).toEqual([]);
	});

	test("a second fetch replaces the earlier copy", async () => {
		const laptop = testContext([]);
		ctxs.push(laptop);
		const out = join(laptop.cwd, "evidence");
		mkdirSync(join(out, ID), { recursive: true });
		writeFileSync(join(out, ID, "stale.txt"), "old\n");
		const r = await unpackInto(out, ID, streamOf(tarOf(session)));
		if (!r.success) throw new Error(r.error);
		expect(readdirSync(join(out, ID))).toEqual(["session.json"]);
	});
});
