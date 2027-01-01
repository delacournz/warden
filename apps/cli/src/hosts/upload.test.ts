import { afterEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { putHost } from "@delacour/warden-core/hosts/registry";
import type { Driver } from "@delacour/warden-e2e/driver/driver.types";
import { checkArgs, defaultPathRoots } from "@delacour/warden-e2e/driver/remote/remote-server";
import { type TestContext, testContext } from "../testing";
import { checkHostCommand } from "./allowlist";
import { installOnHost } from "./install";
import { streamOf, tarOf } from "./safe-unpack.testing";
import { shellQuote, shellSplit } from "./ssh";
import {
	checkUpload,
	isUploadName,
	packTree,
	pruneUploads,
	receiveUpload,
	safeUploadName,
	treeHash,
	UPLOAD_MAX_BYTES,
	UPLOAD_MAX_ENTRIES,
	UPLOAD_OWNER_BYTES,
	UPLOAD_RESERVE_MS,
	UPLOAD_TOTAL_BYTES,
	UPLOAD_WAIT_MS,
	type UploadBudget,
	uploadToHost,
} from "./upload";

const dirs: string[] = [];
const ctxs: TestContext[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	for (const c of ctxs.splice(0)) c.cleanup();
});

function tmp(): string {
	const d = mkdtempSync(join(tmpdir(), "warden-upload-"));
	dirs.push(d);
	return d;
}

function appBundle(root: string, body = "binary"): string {
	const app = join(root, "Example.app");
	mkdirSync(join(app, "Frameworks"), { recursive: true });
	writeFileSync(join(app, "Example"), body);
	chmodSync(join(app, "Example"), 0o755);
	writeFileSync(join(app, "Info.plist"), "<plist/>");
	writeFileSync(join(app, "Frameworks", "x.txt"), "x");
	return app;
}

describe("treeHash", () => {
	test("same files = same hash wherever they are; a changed byte or exec bit changes it", async () => {
		const a = appBundle(tmp());
		const b = appBundle(tmp());
		expect(await treeHash(a)).toBe(await treeHash(b));
		expect(await treeHash(a)).toMatch(/^[0-9a-f]{64}$/);
		const c = appBundle(tmp(), "binarY");
		expect(await treeHash(c)).not.toBe(await treeHash(a));
		chmodSync(join(b, "Example"), 0o644);
		expect(await treeHash(b)).not.toBe(await treeHash(a));
	});

	test("the digest is pinned: a host and a laptop on different versions agree on it", async () => {
		expect(await treeHash(appBundle(tmp()))).toBe("aca3d0e869bd26cc1f48205a494ecb897da615be24ea95de404d361015c03fc1");
		const f = join(tmp(), "app.apk");
		writeFileSync(f, "apk");
		expect(await treeHash(f)).toBe("e05b440f4d357164697a88ab3406c3eb1a14ac6857c7219f635e29a16ff3c45c");
	});

	test("a single file (an .apk) hashes too", async () => {
		const f = join(tmp(), "app.apk");
		writeFileSync(f, "apk");
		expect(await treeHash(f)).toMatch(/^[0-9a-f]{64}$/);
	});
});

describe("receiveUpload", () => {
	test("unpacks into uploads/<hash>/<name> after checking the hash; a second check finds it", async () => {
		const app = appBundle(tmp());
		const hash = await treeHash(app);
		const tar = await packTree(app, tmp());
		const home = tmp();
		expect(checkUpload(home, hash, "Example.app")).toEqual({
			present: false,
			path: join(home, "uploads", hash, "Example.app"),
		});
		const r = await receiveUpload(home, { hash, name: "Example.app" }, Bun.file(tar).stream());
		expect(r).toEqual({ success: true, data: join(home, "uploads", hash, "Example.app") });
		expect(readFileSync(join(home, "uploads", hash, "Example.app", "Example"), "utf8")).toBe("binary");
		expect(checkUpload(home, hash, "Example.app").present).toBe(true);
	});

	test("content that does not match the hash is refused and leaves nothing", async () => {
		const app = appBundle(tmp());
		const tar = await packTree(app, tmp());
		const home = tmp();
		const wrong = "0".repeat(64);
		const r = await receiveUpload(home, { hash: wrong, name: "Example.app" }, Bun.file(tar).stream());
		expect(!r.success && r.error).toContain("does not match");
		expect(existsSync(join(home, "uploads", wrong))).toBe(false);
		expect(readdirSync(join(home, "uploads"))).toEqual([]);
	});

	describe("a caller's uploads, and all uploads, stay under a byte budget", () => {
		const HOUR = 3_600_000;
		/** a full-size build here: each test build is 200 kB, its tar a little more */
		const LIMITS = { maxBytes: 210_000, maxEntries: 100 };
		const build = async (body: string): Promise<{ hash: string; tar: string }> => {
			const app = appBundle(tmp(), body);
			return { hash: await treeHash(app), tar: await packTree(app, tmp()) };
		};
		const send = (home: string, b: { hash: string; tar: string }, owner: string, budget: UploadBudget, now: number) =>
			receiveUpload(home, { hash: b.hash, name: "Example.app" }, Bun.file(b.tar).stream(), LIMITS, {
				owner,
				budget,
				now,
			});
		const age = (home: string, hash: string, at: number) =>
			utimesSync(join(home, "uploads", hash), new Date(at), new Date(at));

		test("the oldest of a caller's uploads go first, once unused for an hour; another caller's stay", async () => {
			const home = tmp();
			const now = Date.now();
			const [a, b, c, other] = await Promise.all(
				["a".repeat(200_000), "b".repeat(200_000), "c".repeat(200_000), "o"].map(build)
			);
			if (!(a && b && c && other)) throw new Error("no builds");
			const budget: UploadBudget = { ownerBytes: 600_000, totalBytes: 1 << 30 };
			expect((await send(home, other, "bob", budget, now)).success).toBe(true);
			expect((await send(home, a, "ann", budget, now)).success).toBe(true);
			expect((await send(home, b, "ann", budget, now)).success).toBe(true);
			age(home, other.hash, now - 5 * HOUR);
			age(home, a.hash, now - 3 * HOUR);
			age(home, b.hash, now - 2 * HOUR);
			expect((await send(home, c, "ann", budget, now)).success).toBe(true);
			expect(
				readdirSync(join(home, "uploads"))
					.filter((e) => !e.startsWith("."))
					.sort()
			).toEqual([b.hash, c.hash, other.hash].sort());
		});

		test("with nothing old enough to remove, the upload is refused and nothing is removed", async () => {
			const home = tmp();
			const now = Date.now();
			const [a, b, c] = await Promise.all(["a".repeat(200_000), "b".repeat(200_000), "c".repeat(200_000)].map(build));
			if (!(a && b && c)) throw new Error("no builds");
			const budget: UploadBudget = { ownerBytes: 600_000, totalBytes: 1 << 30 };
			expect((await send(home, a, "ann", budget, now)).success).toBe(true);
			expect((await send(home, b, "ann", budget, now)).success).toBe(true);
			const r = await send(home, c, "ann", budget, now);
			expect(!r.success && r.error).toContain("this caller's uploads on the host are at their limit (600000 bytes)");
			expect(existsSync(join(home, "uploads", a.hash))).toBe(true);
			expect(existsSync(join(home, "uploads", b.hash))).toBe(true);
			expect(existsSync(join(home, "uploads", c.hash))).toBe(false);
			// another caller still has room
			expect((await send(home, c, "bob", budget, now)).success).toBe(true);
		});

		test("the total budget counts every caller, and removes the oldest whoever sent it", async () => {
			const home = tmp();
			const now = Date.now();
			const [a, b, c] = await Promise.all(["a".repeat(200_000), "b".repeat(200_000), "c".repeat(200_000)].map(build));
			if (!(a && b && c)) throw new Error("no builds");
			const budget: UploadBudget = { ownerBytes: 1 << 30, totalBytes: 600_000 };
			expect((await send(home, a, "ann", budget, now)).success).toBe(true);
			expect((await send(home, b, "bob", budget, now)).success).toBe(true);
			const full = await send(home, c, "cat", budget, now);
			expect(!full.success && full.error).toContain("the host's uploads are at their limit (600000 bytes)");
			age(home, a.hash, now - 2 * HOUR);
			expect((await send(home, c, "cat", budget, now)).success).toBe(true);
			expect(existsSync(join(home, "uploads", a.hash))).toBe(false);
			expect(existsSync(join(home, "uploads", b.hash))).toBe(true);
		});

		test("an upload with no record (a host that just upgraded) counts by its size on disk, for the total", async () => {
			const home = tmp();
			const now = Date.now();
			mkdirSync(join(home, "uploads", "f".repeat(64), "Old.app"), { recursive: true });
			writeFileSync(join(home, "uploads", "f".repeat(64), "Old.app", "bin"), "x".repeat(2000));
			const a = await build("a".repeat(200_000));
			const r = await send(home, a, "ann", { ownerBytes: 1 << 30, totalBytes: 211_000 }, now);
			expect(!r.success && r.error).toContain("the host's uploads are at their limit");
		});

		const held = (home: string): string[] =>
			readdirSync(join(home, "uploads"))
				.filter((e) => !e.startsWith("."))
				.flatMap((hash) => readdirSync(join(home, "uploads", hash)).map((name) => `${hash.slice(0, 4)}/${name}`));

		test("one build sent under several names counts once per copy", async () => {
			const home = tmp();
			const now = Date.now();
			const app = appBundle(tmp(), "a".repeat(200_000));
			const hash = await treeHash(app);
			const budget: UploadBudget = { ownerBytes: 600_000, totalBytes: 1 << 30 };
			const results: boolean[] = [];
			for (const name of ["A.app", "B.app", "C.app", "D.app", "E.app", "F.app"]) {
				const tar = await packTree(app, tmp(), name);
				const r = await receiveUpload(home, { hash, name }, Bun.file(tar).stream(), LIMITS, {
					owner: "ann",
					budget,
					now,
				});
				results.push(r.success);
				if (!r.success) expect(r.error).toContain("this caller's uploads on the host are at their limit");
			}
			expect(results).toEqual([true, true, false, false, false, false]);
			expect(held(home).sort()).toEqual([`${hash.slice(0, 4)}/A.app`, `${hash.slice(0, 4)}/B.app`]);
		});

		test("a copy another caller adds to a build counts for that caller and for the host", async () => {
			const home = tmp();
			const now = Date.now();
			const app = appBundle(tmp(), "a".repeat(200_000));
			const hash = await treeHash(app);
			const named = async (name: string, owner: string, budget: UploadBudget) =>
				receiveUpload(home, { hash, name }, Bun.file(await packTree(app, tmp(), name)).stream(), LIMITS, {
					owner,
					budget,
					now,
				});
			const roomy: UploadBudget = { ownerBytes: 420_000, totalBytes: 1 << 30 };
			expect((await named("A.app", "ann", roomy)).success).toBe(true);
			expect((await named("B.app", "bob", roomy)).success).toBe(true);
			expect((await named("C.app", "bob", roomy)).success).toBe(true);
			// bob holds two copies and ann one: only ann has room for another
			expect((await named("D.app", "bob", roomy)).success).toBe(false);
			expect((await named("D.app", "ann", roomy)).success).toBe(true);
			const full = await named("E.app", "cat", { ownerBytes: 1 << 30, totalBytes: 800_000 });
			expect(!full.success && full.error).toContain("the host's uploads are at their limit");
		});

		test("a copy with no record counts by its size on disk, for the total", async () => {
			const home = tmp();
			const now = Date.now();
			const a = await build("a".repeat(200_000));
			const budget: UploadBudget = { ownerBytes: 1 << 30, totalBytes: 600_000 };
			expect((await send(home, a, "ann", budget, now)).success).toBe(true);
			mkdirSync(join(home, "uploads", a.hash, "Stray.app"));
			writeFileSync(join(home, "uploads", a.hash, "Stray.app", "bin"), "x".repeat(200_000));
			const r = await send(home, await build("b".repeat(200_000)), "bob", budget, now);
			expect(!r.success && r.error).toContain("the host's uploads are at their limit");
		});

		test("receives running at once cannot together pass a caller's budget", async () => {
			const home = tmp();
			const now = Date.now();
			const builds = await Promise.all(["a", "b", "c", "d", "e", "f", "g", "h"].map((c) => build(c.repeat(200_000))));
			const budget: UploadBudget = { ownerBytes: 600_000, totalBytes: 1 << 30 };
			const results = await Promise.all(builds.map((b) => send(home, b, "ann", budget, now)));
			expect(results.filter((r) => r.success)).toHaveLength(2);
			expect(held(home)).toHaveLength(2);
			// nothing stays reserved once they ended: the next upload is judged on what is held
			expect(
				readdirSync(join(home, "uploads"))
					.filter((e) => e.startsWith("."))
					.sort()
			).toEqual([".ledger"]);
		});

		test("receives running at once cannot together pass the host's budget", async () => {
			const home = tmp();
			const now = Date.now();
			const builds = await Promise.all(["a", "b", "c", "d", "e", "f"].map((c) => build(c.repeat(200_000))));
			const budget: UploadBudget = { ownerBytes: 1 << 30, totalBytes: 600_000 };
			const results = await Promise.all(builds.map((b, i) => send(home, b, `caller-${i}`, budget, now)));
			expect(results.filter((r) => r.success)).toHaveLength(2);
			expect(held(home)).toHaveLength(2);
		});

		test("more small uploads at once than the budget has full-size room for all land, taking turns", async () => {
			const home = tmp();
			const now = Date.now();
			const builds = await Promise.all(["a", "b", "c", "d", "e", "f"].map((c) => build(c.repeat(1000))));
			// room for four full-size builds: the fifth and sixth wait for one of them to end
			const budget: UploadBudget = { ownerBytes: 4 * LIMITS.maxBytes, totalBytes: 1 << 30 };
			let most = 0;
			let waits = 0;
			const sleep = async () => {
				waits++;
				most = Math.max(most, readdirSync(join(home, "uploads", ".reserved")).length);
				await Bun.sleep(1);
			};
			const results = await Promise.all(
				builds.map((b) =>
					receiveUpload(home, { hash: b.hash, name: "Example.app" }, Bun.file(b.tar).stream(), LIMITS, {
						owner: "ann",
						budget,
						now,
						sleep,
					})
				)
			);
			expect(results.map((r) => r.success)).toEqual([true, true, true, true, true, true]);
			expect(waits).toBeGreaterThan(0);
			expect(most).toBeLessThanOrEqual(4);
			expect(held(home)).toHaveLength(6);
		});

		test("an upload that has to wait for uploads in progress removes no stored build", async () => {
			const home = tmp();
			const now = Date.now();
			const idle = await build("i".repeat(1000));
			// room for the idle build and four full-size ones: the fifth receive waits, and removing the idle build
			// would not let it start
			const budget: UploadBudget = { ownerBytes: 4 * LIMITS.maxBytes + 5_000, totalBytes: 1 << 30 };
			expect((await send(home, idle, "ann", budget, now)).success).toBe(true);
			age(home, idle.hash, now - 2 * HOUR);
			const builds = await Promise.all(["a", "b", "c", "d", "e"].map((c) => build(c.repeat(1000))));
			let waits = 0;
			const results = await Promise.all(
				builds.map((b) =>
					receiveUpload(home, { hash: b.hash, name: "Example.app" }, Bun.file(b.tar).stream(), LIMITS, {
						owner: "ann",
						budget,
						now,
						sleep: async () => {
							waits++;
							await Bun.sleep(1);
						},
					})
				)
			);
			expect(results.map((r) => r.success)).toEqual([true, true, true, true, true]);
			expect(waits).toBeGreaterThan(0);
			expect(existsSync(join(home, "uploads", idle.hash, "Example.app"))).toBe(true);
		});

		test("an upload refused for the host's budget removes none of the caller's stored builds", async () => {
			const home = tmp();
			const now = Date.now();
			const [a, b, c] = await Promise.all(["a".repeat(200_000), "b".repeat(200_000), "c".repeat(200_000)].map(build));
			if (!(a && b && c)) throw new Error("no builds");
			const roomy: UploadBudget = { ownerBytes: 1 << 30, totalBytes: 1 << 30 };
			expect((await send(home, a, "ann", roomy, now)).success).toBe(true);
			expect((await send(home, b, "bob", roomy, now)).success).toBe(true);
			age(home, a.hash, now - 2 * HOUR);
			// ann's budget has room once her idle build goes, the host's has none either way
			const r = await send(home, c, "ann", { ownerBytes: 400_000, totalBytes: 200_000 }, now);
			expect(!r.success && r.error).toContain("the host's uploads are at their limit");
			expect(existsSync(join(home, "uploads", a.hash))).toBe(true);
		});

		describe("room held for a receive in progress", () => {
			const reserve = (home: string, r: { owner: string; bytes: number; pid: number; atMs: number }) => {
				mkdirSync(join(home, "uploads", ".reserved"), { recursive: true });
				writeFileSync(join(home, "uploads", ".reserved", "left.json"), JSON.stringify(r));
			};
			const budget: UploadBudget = { ownerBytes: 400_000, totalBytes: 1 << 30 };
			const slept = { ms: 0 };
			const sendWith = (home: string, b: { hash: string; tar: string }, now: number, alive: boolean) =>
				receiveUpload(home, { hash: b.hash, name: "Example.app" }, Bun.file(b.tar).stream(), LIMITS, {
					owner: "ann",
					budget,
					now,
					pidAlive: () => alive,
					sleep: async (ms) => {
						slept.ms += ms;
					},
				});

			test("counts while its process lives: the next upload waits UPLOAD_WAIT_MS for it, then is refused", async () => {
				const home = tmp();
				const now = Date.now();
				slept.ms = 0;
				reserve(home, { owner: "ann", bytes: 210_000, pid: 4242, atMs: now - 60_000 });
				const r = await sendWith(home, await build("a".repeat(200_000)), now, true);
				expect(!r.success && r.error).toContain("this caller's uploads on the host are at their limit");
				expect(!r.success && r.error).toContain("uploads in progress");
				expect(slept.ms).toBe(UPLOAD_WAIT_MS);
				expect(existsSync(join(home, "uploads", ".reserved", "left.json"))).toBe(true);
			});

			test("is given up once its process is gone", async () => {
				const home = tmp();
				const now = Date.now();
				reserve(home, { owner: "ann", bytes: 210_000, pid: 4242, atMs: now - 60_000 });
				expect((await sendWith(home, await build("a".repeat(200_000)), now, false)).success).toBe(true);
				expect(existsSync(join(home, "uploads", ".reserved"))).toBe(false);
			});

			test("is given up after UPLOAD_RESERVE_MS even if its pid is in use again", async () => {
				const home = tmp();
				const now = Date.now();
				reserve(home, { owner: "ann", bytes: 210_000, pid: 4242, atMs: now - UPLOAD_RESERVE_MS - 1 });
				expect((await sendWith(home, await build("a".repeat(200_000)), now, true)).success).toBe(true);
			});

			test("an unreadable one is removed, and the prune leaves live ones alone", async () => {
				const home = tmp();
				const now = Date.now();
				mkdirSync(join(home, "uploads", ".reserved"), { recursive: true });
				writeFileSync(join(home, "uploads", ".reserved", "junk.json"), "{");
				expect((await sendWith(home, await build("a".repeat(200_000)), now, true)).success).toBe(true);
				reserve(home, { owner: "bob", bytes: 1, pid: 4242, atMs: now });
				const old = new Date(now - 3 * HOUR);
				utimesSync(join(home, "uploads", ".reserved"), old, old);
				expect(pruneUploads(home, now)).toEqual([]);
				expect(existsSync(join(home, "uploads", ".reserved", "left.json"))).toBe(true);
			});
		});

		test("the budgets leave room for several full-size builds", () => {
			expect(UPLOAD_OWNER_BYTES).toBe(4 * UPLOAD_MAX_BYTES);
			expect(UPLOAD_TOTAL_BYTES).toBe(16 * UPLOAD_MAX_BYTES);
		});
	});

	test("caps are bounded and sized for real builds", () => {
		expect(UPLOAD_MAX_BYTES).toBe(4 * 1024 ** 3);
		expect(UPLOAD_MAX_ENTRIES).toBe(100_000);
	});

	const hostile: { what: string; tar: Uint8Array; why: string; limits?: { maxBytes: number; maxEntries: number } }[] = [
		{
			what: "a symlink entry",
			tar: tarOf([
				{ type: "dir", name: "Example.app/" },
				{ type: "symlink", name: "Example.app/key", target: "/etc/hosts" },
			]),
			why: "link",
		},
		{
			what: "an entry outside the name",
			tar: tarOf([{ type: "file", name: "../escape", body: "x" }]),
			why: "..",
		},
		{
			what: "an archive over the byte cap",
			tar: tarOf([{ type: "file", name: "Example.app", body: "z".repeat(8192) }]),
			why: "bytes",
			limits: { maxBytes: 4096, maxEntries: 10 },
		},
		{
			what: "one entry too many",
			tar: tarOf([
				{ type: "dir", name: "Example.app/" },
				{ type: "file", name: "Example.app/a", body: "a" },
				{ type: "file", name: "Example.app/b", body: "b" },
			]),
			why: "entries",
			limits: { maxBytes: 1 << 20, maxEntries: 2 },
		},
	];

	for (const { what, tar, why, limits } of hostile) {
		test(`refused, nothing left: ${what}`, async () => {
			const home = tmp();
			const r = await receiveUpload(home, { hash: "a".repeat(64), name: "Example.app" }, streamOf(tar), limits);
			expect(!r.success && r.error).toContain(why);
			expect(readdirSync(join(home, "uploads"))).toEqual([]);
		});
	}

	test("an upload at exactly the entry cap still lands", async () => {
		const app = appBundle(tmp());
		const hash = await treeHash(app);
		const tar = await packTree(app, tmp());
		const home = tmp();
		const r = await receiveUpload(home, { hash, name: "Example.app" }, Bun.file(tar).stream(), {
			maxBytes: 1 << 20,
			maxEntries: 5,
		});
		expect(r).toEqual({ success: true, data: join(home, "uploads", hash, "Example.app") });
	});

	test("uploads unused for longer than the keep window are pruned; a recent or kept one stays", () => {
		const home = tmp();
		for (const h of ["old", "new", "kept"]) mkdirSync(join(home, "uploads", h), { recursive: true });
		const now = Date.now();
		const old = new Date(now - 8 * 86_400_000);
		utimesSync(join(home, "uploads", "old"), old, old);
		utimesSync(join(home, "uploads", "kept"), old, old);
		expect(pruneUploads(home, now, 7 * 86_400_000, "kept")).toEqual(["old"]);
		expect(existsSync(join(home, "uploads", "new"))).toBe(true);
		expect(existsSync(join(home, "uploads", "kept"))).toBe(true);
	});

	test("names are one plain path segment", () => {
		expect(isUploadName("Example.app")).toBe(true);
		expect(isUploadName("app-release.apk")).toBe(true);
		for (const bad of ["", ".", "..", "a/b", "../x", "-rf"]) expect(isUploadName(bad)).toBe(false);
	});
});

describe("an upload installs through the served driver's policy", () => {
	for (const kind of ["app", "apk"] as const) {
		test(`a received ${kind} is what app.install accepts`, async () => {
			const src = tmp();
			let build: string;
			if (kind === "app") build = appBundle(src);
			else {
				build = join(src, "app-release.apk");
				writeFileSync(build, "apk");
			}
			const hash = await treeHash(build);
			const tar = await packTree(build, tmp());
			const home = tmp();
			const name = kind === "app" ? "Example.app" : "app-release.apk";
			const got = await receiveUpload(home, { hash, name }, Bun.file(tar).stream());
			if (!got.success) throw new Error(got.error);
			const checked = checkArgs("app.install", [got.data], defaultPathRoots("SIM-1", { WARDEN_HOME: home }), "ios");
			expect(checked.success).toBe(true);
		});
	}
});

describe("uploadToHost", () => {
	test("a build holding a hard link is refused before anything is sent", async () => {
		const ctx = testContext([]);
		ctxs.push(ctx);
		putHost(ctx.db, { name: "mac", ssh: { hostname: "mac.tail" }, addedAt: 1 });
		const app = appBundle(tmp());
		linkSync(join(app, "Info.plist"), join(app, "Copy.plist"));
		let sent = false;
		ctx.exec = async () => {
			sent = true;
			return { exitCode: 0, stdout: JSON.stringify({ present: false, path: "/h/x" }), stderr: "" };
		};
		const r = await uploadToHost(ctx, "mac", app, {
			upload: async () => {
				sent = true;
				return { exitCode: 0, stdout: "", stderr: "" };
			},
		});
		expect(!r.success && r.error).toContain("hard link");
		expect(sent).toBe(false);
	});

	test("a build holding a symlink is refused before anything is sent", async () => {
		const ctx = testContext([]);
		ctxs.push(ctx);
		putHost(ctx.db, { name: "mac", ssh: { hostname: "mac.tail" }, addedAt: 1 });
		const app = appBundle(tmp());
		symlinkSync("Info.plist", join(app, "link.plist"));
		const calls: string[][] = [];
		ctx.exec = async (cmd) => {
			calls.push([...cmd]);
			return { exitCode: 0, stdout: JSON.stringify({ present: false, path: "/h/x" }), stderr: "" };
		};
		const r = await uploadToHost(ctx, "mac", app, {
			upload: async (argv) => {
				calls.push([...argv]);
				return { exitCode: 0, stdout: "", stderr: "" };
			},
		});
		expect(!r.success && r.error).toContain("symlink");
		expect(calls).toEqual([]);
	});

	test("asks the host first; a build it already has is not sent again", async () => {
		const ctx = testContext([]);
		ctxs.push(ctx);
		putHost(ctx.db, { name: "mac", ssh: { hostname: "mac.tail" }, addedAt: 1 });
		const app = appBundle(tmp());
		const hash = await treeHash(app);
		const sent: string[][] = [];
		ctx.exec = async (cmd) => {
			const remote = cmd.slice(cmd.indexOf("--") + 2);
			return {
				exitCode: 0,
				stdout: JSON.stringify({ present: true, path: `/h/uploads/${hash}/Example.app` }),
				stderr: remote.join(" "),
			};
		};
		const r = await uploadToHost(ctx, "mac", app, {
			upload: async (argv) => {
				sent.push([...argv]);
				return { exitCode: 0, stdout: "", stderr: "" };
			},
		});
		expect(r).toEqual({ success: true, data: `/h/uploads/${hash}/Example.app` });
		expect(sent).toEqual([]);
	});

	test("a build the host lacks is packed and streamed to __host-recv", async () => {
		const ctx = testContext([]);
		ctxs.push(ctx);
		putHost(ctx.db, { name: "mac", ssh: { hostname: "mac.tail" }, addedAt: 1 });
		const app = appBundle(tmp());
		const hash = await treeHash(app);
		ctx.exec = async () => ({ exitCode: 0, stdout: JSON.stringify({ present: false, path: "/h/x" }), stderr: "" });
		const sent: string[][] = [];
		const r = await uploadToHost(ctx, "mac", app, {
			upload: async (argv, file) => {
				sent.push([...argv]);
				expect(existsSync(file)).toBe(true);
				return { exitCode: 0, stdout: JSON.stringify({ path: `/h/uploads/${hash}/Example.app` }), stderr: "" };
			},
		});
		expect(r.success && r.data).toBe(`/h/uploads/${hash}/Example.app`);
		expect(sent[0]?.slice(-7)).toEqual(["warden", "__host-recv", "--hash", hash, "--name", "Example.app", "--json"]);
	});

	test("the __host-recv lines a laptop sends pass the host's served-flag allow-list", () => {
		const hash = "f".repeat(64);
		for (const name of ["Example.app", "app-release.apk", "My App+1.app"]) {
			const send = ["warden", "__host-recv", "--hash", hash, "--name", name, "--json"];
			const check = ["warden", "__host-recv", "--hash", hash, "--name", name, "--check", "--json"];
			for (const argv of [send, check]) {
				const checked = checkHostCommand(argv.map(shellQuote).join(" "));
				expect(checked.success ? "ok" : checked.error).toBe("ok");
			}
		}
	});
});

describe("safeUploadName", () => {
	test("a name a host already takes is unchanged", () => {
		for (const name of ["Example.app", "app-release.apk", "My App+1.app", "a_b.2.app"]) {
			expect(safeUploadName(name)).toBe(name);
		}
	});

	test("accents fold to ASCII, anything else becomes _, the extension stays", () => {
		expect(safeUploadName("Café.app")).toBe("Cafe.app");
		expect(safeUploadName("Cafe\u0301.app")).toBe("Cafe.app");
		expect(safeUploadName("Bob's App.app")).toBe("Bob_s App.app");
		expect(safeUploadName("App (Dev).app")).toBe("App _Dev_.app");
		expect(safeUploadName("-nightly.apk")).toBe("_-nightly.apk");
		expect(safeUploadName("(Dev).app")).toBe("_Dev_.app");
	});

	test("a name with no letter or digit left is app.<ext>", () => {
		expect(safeUploadName("日本語.app")).toBe("app.app");
		expect(safeUploadName("📱.apk")).toBe("app.apk");
		expect(safeUploadName(".app")).toBe("app.app");
	});

	test("whatever comes in, the host takes what goes out", () => {
		for (const name of ["Café.app", " .app", "..", "a\nb.app", "$(x).apk", "é".repeat(300), `${"ﷺ".repeat(80)}a.app`]) {
			const safe = safeUploadName(name);
			expect(isUploadName(safe)).toBe(true);
			expect(safe.length).toBeLessThanOrEqual(255);
		}
	});
});

describe("uploadToHost with a name a host does not take", () => {
	/** A host in this process: `--check` and `__host-recv` answered by the real functions over `home`. */
	function loopbackHost(): { ctx: TestContext; home: string; send: (build: string) => Promise<string> } {
		const ctx = testContext([]);
		ctxs.push(ctx);
		putHost(ctx.db, { name: "mac", ssh: { hostname: "mac.tail" }, addedAt: 1 });
		const home = tmp();
		const remoteArgs = (argv: readonly string[]): ((flag: string) => string) => {
			const split = shellSplit(argv.slice(argv.indexOf("--") + 1).join(" "));
			const words = split.success ? split.data : [];
			return (flag) => words[words.indexOf(flag) + 1] ?? "";
		};
		ctx.exec = async (cmd) => {
			const flag = remoteArgs(cmd);
			const found = checkUpload(home, flag("--hash"), flag("--name"));
			return { exitCode: 0, stdout: JSON.stringify(found), stderr: "" };
		};
		const send = async (build: string): Promise<string> => {
			const installed: string[] = [];
			const r = await installOnHost(
				ctx,
				{
					id: "l1",
					resource: { kind: "remote-device", host: "mac", remoteLeaseId: "r1", platform: "ios", deviceId: "SIM-1" },
				} as unknown as Parameters<typeof installOnHost>[1],
				build,
				{
					upload: (c, host, path) =>
						uploadToHost(c, host, path, {
							upload: async (argv, file) => {
								const flag = remoteArgs(argv);
								const got = await receiveUpload(
									home,
									{ hash: flag("--hash"), name: flag("--name") },
									Bun.file(file).stream()
								);
								return got.success
									? { exitCode: 0, stdout: JSON.stringify({ path: got.data }), stderr: "" }
									: { exitCode: 1, stdout: "", stderr: got.error };
							},
						}),
					connect: async () => ({
						success: true,
						data: {
							app: {
								install: async (path: string) => {
									const checked = checkArgs(
										"app.install",
										[path],
										defaultPathRoots("SIM-1", { WARDEN_HOME: home }),
										"ios"
									);
									if (checked.success) installed.push(path);
									return { success: true, data: undefined };
								},
							},
							close: async () => {},
						} as unknown as Driver,
					}),
				}
			);
			if (!r.success) throw new Error(r.error);
			expect(installed).toEqual([r.data]);
			return r.data;
		};
		return { ctx, home, send };
	}

	function named(name: string, body = "binary"): string {
		const root = tmp();
		const app = join(root, name);
		renameSync(appBundle(root, body), app);
		return app;
	}

	test.each([
		["Café.app", "Cafe.app"],
		["Bob's App.app", "Bob_s App.app"],
		["App (Dev).app", "App _Dev_.app"],
	])("%s uploads and installs as %s", async (name, safe) => {
		const { ctx, home, send } = loopbackHost();
		const app = named(name);
		const hash = await treeHash(app);
		expect(await send(app)).toBe(join(home, "uploads", hash, safe));
		expect(readFileSync(join(home, "uploads", hash, safe, "Example"), "utf8")).toBe("binary");
		// the second send finds it, and nothing is left in the laptop's scratch dir
		expect(await send(app)).toBe(join(home, "uploads", hash, safe));
		expect(readdirSync(join(ctx.env.WARDEN_HOME ?? "", "uploads-out"))).toEqual([]);
	});

	test("an .apk with such a name is sent under a safe one too", async () => {
		const { home, send } = loopbackHost();
		const apk = join(tmp(), "Café (1).apk");
		writeFileSync(apk, "apk");
		expect(await send(apk)).toBe(join(home, "uploads", await treeHash(apk), "Cafe _1_.apk"));
	});

	test("two names that fold to the same safe name do not collide", async () => {
		const { send } = loopbackHost();
		const a = await send(named("Café.app", "one"));
		const b = await send(named("Cafe\u0300.app", "two"));
		expect(a).not.toBe(b);
		expect(readFileSync(join(a, "Example"), "utf8")).toBe("one");
		expect(readFileSync(join(b, "Example"), "utf8")).toBe("two");
	});

	test("a failed send names the build as the laptop knows it", async () => {
		const { ctx } = loopbackHost();
		const r = await uploadToHost(ctx, "mac", named("Café.app"), {
			upload: async () => ({ exitCode: 1, stdout: "", stderr: "disk full" }),
		});
		expect(!r.success && r.error).toBe("mac: upload of Café.app failed: disk full");
	});
});
