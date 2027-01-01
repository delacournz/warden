import { dirname, join } from "node:path";

const SELF = "callsite.ts";
/** The runner modules between `test()` and the spec, next to this one in the sources. */
const RUNNER_FILES = [SELF, "scope.ts", "test.ts", "attempt.ts"] as const;

/**
 * Which files' frames are never "the spec", given where this module runs from. From the sources: the runner's own
 * modules and the package entry (this package's specs and tests live beside them). Bundled (the copy warden ships, the
 * npm package): every file next to this one, since the modules are merged into chunks with generated names.
 */
export function ownFrames(dir: string, file: string): (path: string) => boolean {
	if (file !== SELF) return (path) => dirname(path) === dir;
	const own: ReadonlySet<string> = new Set([
		...RUNNER_FILES.map((name) => join(dir, name)),
		join(dir, "..", "index.ts"),
	]);
	return (path) => own.has(path);
}

const isOwn = ownFrames(import.meta.dir, import.meta.file);

/** `at fn (/abs/file.ts:12:3)`, `at /abs/file.ts:12:3` and bun's module-level `at /abs/file.ts:5` (no column). */
const FRAME = /(?:\(|\s)((?:file:\/\/)?\/[^\s()]+?):\d+(?::\d+)?\)?\s*$/;

/** The absolute path of the first stack frame outside the e2e runner: the spec file calling `test()`. */
export function callerFile(
	stack: string | undefined = new Error().stack,
	/** more files that never count as the caller (an API that resolves paths against the spec) */
	extraOwn: (path: string) => boolean = () => false
): string {
	for (const line of (stack ?? "").split("\n")) {
		const raw = FRAME.exec(line)?.[1];
		if (raw === undefined) continue;
		const path = raw.startsWith("file://") ? raw.slice("file://".length) : raw;
		if (isOwn(path) || extraOwn(path) || path.includes("/node_modules/")) continue;
		return path;
	}
	return "unknown";
}
