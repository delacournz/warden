#!/usr/bin/env bun
/**
 * `bun native/scripts/stream.ts` (`native:stream`) — release-build the live stream publisher `warden-stream`
 * (`crates/warden-stream`, Rust: lto, stripped) and stage it in `native/dist/` beside `warden-simd`, signed ad hoc.
 * Run after `native:build` (which recreates `dist/`); needs cargo. `build:npm --require-helper` and the helper release
 * tarball then ship it; `warden __device-stream` finds it beside the helper.
 */
import { copyFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { bunExec, execError } from "@delacour/warden-core/exec";

export const STREAM_BINARY = "warden-stream";

export type StreamPlan = { build: string[]; copy: { from: string; to: string }; sign: string[] };

export function streamSteps(input: { repoRoot: string; dist: string }): StreamPlan {
	const crate = join(input.repoRoot, "crates", "warden-stream");
	const to = join(input.dist, STREAM_BINARY);
	return {
		build: [
			"cargo",
			"build",
			"--release",
			"--locked",
			"--manifest-path",
			join(crate, "Cargo.toml"),
			"--bin",
			STREAM_BINARY,
		],
		copy: { from: join(crate, "target", "release", STREAM_BINARY), to },
		sign: ["codesign", "-s", "-", "--force", to],
	};
}

export async function main(): Promise<number> {
	const nativeDir = resolve(import.meta.dir, "..");
	const dist = join(nativeDir, "dist");
	if (!existsSync(dist)) {
		console.error("stream: native/dist is missing: run `bun run --cwd packages/e2e native:build` first");
		return 1;
	}
	const plan = streamSteps({ repoRoot: resolve(nativeDir, "../../.."), dist });
	console.log(`stream: ${plan.build.join(" ")}`);
	const built = await bunExec(plan.build, { timeoutMs: 30 * 60_000 });
	if (built.exitCode !== 0) throw new Error(execError(plan.build, built));
	copyFileSync(plan.copy.from, plan.copy.to);
	const signed = await bunExec(plan.sign);
	if (signed.exitCode !== 0) throw new Error(execError(plan.sign, signed));
	console.log(`stream: staged ${plan.copy.to}`);
	return 0;
}

if (import.meta.main) {
	main().then(
		(code) => process.exit(code),
		(error: unknown) => {
			console.error(`stream: ${error instanceof Error ? error.message : String(error)}`);
			process.exit(1);
		}
	);
}
