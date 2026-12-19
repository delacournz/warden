import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { STREAM_BINARY, streamSteps } from "./stream";

describe("streamSteps", () => {
	test("release-builds the crate, copies the binary into dist, then signs it ad hoc", () => {
		const plan = streamSteps({ repoRoot: "/r", dist: "/r/packages/e2e/native/dist" });
		expect(plan.build).toEqual([
			"cargo",
			"build",
			"--release",
			"--locked",
			"--manifest-path",
			"/r/crates/warden-stream/Cargo.toml",
			"--bin",
			STREAM_BINARY,
		]);
		expect(plan.copy).toEqual({
			from: "/r/crates/warden-stream/target/release/warden-stream",
			to: "/r/packages/e2e/native/dist/warden-stream",
		});
		expect(plan.sign).toEqual(["codesign", "-s", "-", "--force", "/r/packages/e2e/native/dist/warden-stream"]);
	});

	test("the crate and its lockfile are where the plan says (so --locked builds)", () => {
		const root = join(import.meta.dir, "../../../..");
		expect(existsSync(join(root, "crates/warden-stream/Cargo.toml"))).toBe(true);
		expect(existsSync(join(root, "crates/warden-stream/Cargo.lock"))).toBe(true);
	});
});
