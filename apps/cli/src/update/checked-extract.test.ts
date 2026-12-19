import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sealTree } from "./checked-extract";

describe("sealTree", () => {
	let root: string;
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "warden-seal-tree-"));
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	const mode = (path: string) => statSync(path).mode & 0o7777;
	/** chmod after writing, so the umask does not decide the starting mode */
	const file = (name: string, start: number) => {
		const path = join(root, name);
		writeFileSync(path, "x");
		chmodSync(path, start);
		return path;
	};

	test("keep: packed modes stay, less setuid / setgid / sticky and group / other write", () => {
		const setuid = file("setuid", 0o4777);
		const shared = file("shared", 0o666);
		const own = file("own-exec", 0o700);
		const secret = file("secret", 0o600);
		const plain = file("plain", 0o644);
		const sticky = join(root, "sticky-dir");
		mkdirSync(sticky);
		chmodSync(sticky, 0o1777);
		expect(sealTree(root, { label: "viewer", modes: "keep" })).toEqual({ success: true, data: undefined });
		expect(mode(setuid)).toBe(0o755);
		expect(mode(shared)).toBe(0o644);
		expect(mode(own)).toBe(0o700);
		expect(mode(secret)).toBe(0o600);
		expect(mode(plain)).toBe(0o644);
		expect(mode(sticky)).toBe(0o755);
	});

	test("normalize: executables 0755, other files 0644", () => {
		const own = file("own-exec", 0o700);
		const secret = file("secret", 0o600);
		expect(sealTree(root, { label: "helper", modes: "normalize" })).toEqual({ success: true, data: undefined });
		expect(mode(own)).toBe(0o755);
		expect(mode(secret)).toBe(0o644);
	});

	test("a link's target is not changed through the link", () => {
		mkdirSync(join(root, "a"));
		const target = file("a/target", 0o4777);
		mkdirSync(join(root, "b"));
		symlinkSync("../a/target", join(root, "b", "link"));
		chmodSync(target, 0o4777);
		const before = lstatSync(join(root, "b", "link")).mode;
		const walkLinkFirst = sealTree(join(root, "b"), { label: "viewer", modes: "keep" });
		expect(walkLinkFirst).toEqual({ success: false, error: "link links outside the viewer (../a/target)" });
		expect(mode(target)).toBe(0o4777);
		expect(lstatSync(join(root, "b", "link")).mode).toBe(before);
	});

	test("errors name the label", () => {
		mkdirSync(join(root, "sub"));
		symlinkSync("/etc", join(root, "sub", "etc"));
		expect(sealTree(root, { label: "viewer", modes: "keep" })).toEqual({
			success: false,
			error: "sub/etc links outside the viewer (/etc)",
		});
	});
});
