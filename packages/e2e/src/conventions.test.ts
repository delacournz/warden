import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * Static scans for the package's structural rules. Each failure message says what to do; an allowlist entry is
 * a decision to justify in review, not a way to go green.
 */
const pkg = join(import.meta.dir, "..");

function filesUnder(dir: string, extension: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		if (entry.name === "node_modules" || entry.name === ".build" || entry.name === "dist") return [];
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return filesUnder(path, extension);
		return entry.name.endsWith(extension) ? [path] : [];
	});
}

const rel = (path: string): string => relative(pkg, path);
const read = (path: string): string => readFileSync(path, "utf8");

describe("idb seam", () => {
	/** Only these import idb's FB* frameworks; everything else reaches idb through the seams in `Device/Seams.swift`. */
	const allowed = new Set([
		"native/ios/Sources/warden-simd/Device/IdbAdapterAX.swift",
		"native/ios/Sources/warden-simd/Device/IdbAdapterDevice.swift",
		"native/ios/Sources/warden-simd/Device/IdbAdapterErrors.swift",
	]);

	test("`import FB*` in Sources appears only in the IdbAdapter*.swift files", () => {
		const offenders = filesUnder(join(pkg, "native", "ios", "Sources"), ".swift")
			.filter((file) => /^\s*(@\w+\s+)*import\s+FB\w+/m.test(read(file)))
			.map(rel)
			.filter((file) => !allowed.has(file));
		expect(
			offenders,
			"idb is imported only by Device/IdbAdapter*.swift; expose what you need through a protocol in Device/Seams.swift and implement it in an adapter"
		).toEqual([]);
	});
});

describe("package boundary", () => {
	const forbidden: ReadonlyArray<{ pattern: RegExp; why: string }> = [
		{ pattern: /["'](?:\.\.\/)+apps\//, why: "reaches into apps/ by relative path" },
		{
			pattern: /["']@delacour\/warden(?:\/[^"']*)?["']/,
			why: "imports the CLI (@delacour/warden); the CLI imports this package, never the reverse",
		},
		{
			pattern: /["']@delacour\/warden-perf(?:\/[^"']*)?["']/,
			why: "imports packages/perf; src/perf shells out to WARDEN_BIN instead",
		},
		{
			pattern: /["']@delacour\/warden-core\/(?:claim|allocate|lease[\w-]*|capacity|inventory|host)["']/,
			why: "imports core lease code; leasing belongs to the CLI, the spec process receives a udid",
		},
	];

	test("src/ imports nothing from apps/cli, packages/perf or core's lease modules", () => {
		const hits: string[] = [];
		for (const file of filesUnder(join(pkg, "src"), ".ts")) {
			const source = read(file);
			for (const { pattern, why } of forbidden) {
				const importLines = source.split("\n").filter((line) => /\b(?:from|import)\b/.test(line) && pattern.test(line));
				for (const line of importLines) hits.push(`${rel(file)}: ${why}: ${line.trim()}`);
			}
		}
		expect(
			hits,
			"src/ may not depend on the CLI, perf or lease code: pass the data in through env.ts or inject it"
		).toEqual([]);
	});
});

describe("tests never reach a real device", () => {
	/** Test files allowed to spawn a device tool; none today. Add a path only with a reason next to it. */
	const allowed = new Set<string>([]);
	const spawnOfDeviceTool =
		/(?:Bun\.spawn(?:Sync)?|execFile(?:Sync)?|execSync|spawn(?:Sync)?|exec)\(\s*(?:\[\s*)?["'`](?:[\w./-]*\/)?(?:xcrun|simctl|adb|warden-simd|devicectl)["'`]/;
	const shellOfDeviceTool = /\$`\s*(?:[\w./-]*\/)?(?:xcrun|simctl|adb|warden-simd|devicectl)\b/;

	test("no *.test.ts spawns xcrun, simctl, adb, devicectl or warden-simd", () => {
		const offenders = [
			...filesUnder(join(pkg, "src"), ".test.ts"),
			...filesUnder(join(pkg, "native", "scripts"), ".test.ts"),
		]
			.filter((file) => {
				const source = read(file);
				return spawnOfDeviceTool.test(source) || shellOfDeviceTool.test(source);
			})
			.map(rel)
			.filter((file) => !allowed.has(file));
		expect(
			offenders,
			"a test must not run real simctl/adb/warden-simd: inject Exec, use driver.testing.ts or native/scripts/fake-*.ts"
		).toEqual([]);
	});
});

describe("ios-runner project.yml", () => {
	test("sets no literal DEVELOPMENT_TEAM", () => {
		const settings = read(join(pkg, "native", "ios-runner", "project.yml"))
			.split("\n")
			.filter((line) => !line.trim().startsWith("#"));
		const literal = settings.filter((line) => /^\s*DEVELOPMENT_TEAM\s*:\s*\S/.test(line));
		expect(
			literal,
			"no team id is committed: xcodebuild takes DEVELOPMENT_TEAM from the environment or command line"
		).toEqual([]);
	});
});
