import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Toolchain } from "../build";
import {
	checkTools,
	compileSteps,
	FIXTURE_DIR,
	FIXTURE_IDS,
	FIXTURE_PACKAGE,
	fixtureTools,
	packageSteps,
} from "./build-native-app";

const toolchain: Toolchain = {
	javac: "javac",
	d8: "/sdk/build-tools/37.0.0/d8",
	androidJar: "/sdk/platforms/android-36/android.jar",
	buildTools: "37.0.0",
	platform: "android-36",
};
const paths = { out: "/out", work: "/out/work" };

describe("fixtureTools", () => {
	test("says what is missing without an SDK", () => {
		const found = fixtureTools({ ANDROID_HOME: "/nope" }, "/nope-home");
		expect(found.success).toBe(false);
		if (!found.success) expect(found.error).toContain("Android SDK not usable");
	});
});

describe("checkTools", () => {
	const tools = { toolchain, aapt2: "/bt/aapt2", zipalign: "/bt/zipalign", apksigner: "/bt/apksigner" };

	test("passes when every tool is there and the JDK answers", async () => {
		const res = await checkTools(
			tools,
			async () => ({ exitCode: 0, stdout: "", stderr: "" }),
			() => true
		);
		expect(res.success).toBe(true);
	});

	test("names a missing build tool", async () => {
		const res = await checkTools(
			tools,
			async () => ({ exitCode: 0, stdout: "", stderr: "" }),
			(path) => path !== "/bt/zipalign"
		);
		expect(res).toEqual({ success: false, error: "missing /bt/zipalign: install Android SDK build-tools" });
	});

	test("names a missing JDK", async () => {
		const res = await checkTools(
			tools,
			async (cmd) => ({ exitCode: cmd[0] === "javac" ? 127 : 0, stdout: "", stderr: "" }),
			() => true
		);
		expect(res.success).toBe(false);
		if (!res.success) expect(res.error).toContain("JDK");
	});
});

describe("build steps", () => {
	const tools = { toolchain, aapt2: "aapt2", zipalign: "zipalign", apksigner: "apksigner" };

	test("compile: aapt2 compile + link (writing R.java), then javac over the activity and R", () => {
		const steps = compileSteps(tools, paths);
		expect(steps.map((s) => s.argv[0])).toEqual(["aapt2", "aapt2", "javac"]);
		expect(steps[1]?.argv).toContain("--java");
		expect(steps[2]?.argv.at(-1)).toBe(`/out/work/gen/${FIXTURE_PACKAGE.replaceAll(".", "/")}/R.java`);
	});

	test("package: d8, zip, zipalign, keytool, apksigner into <out>/native-fixture.apk", () => {
		const steps = packageSteps(tools, paths, ["/out/work/classes/A.class"]);
		expect(steps.map((s) => s.argv[0])).toEqual([toolchain.d8, "zip", "zipalign", "keytool", "apksigner"]);
		expect(steps[1]?.cwd).toBe("/out/work");
		expect(steps.at(-1)?.argv).toContain("/out/native-fixture.apk");
	});
});

describe("the fixture's views", () => {
	const layout = readFileSync(join(FIXTURE_DIR, "res/layout/main.xml"), "utf8");
	const readme = readFileSync(join(FIXTURE_DIR, "README.md"), "utf8");

	test("each has the listed resource-id and contentDescription, and the README names both", () => {
		for (const { id, description } of FIXTURE_IDS) {
			expect(layout).toContain(`android:id="@+id/${id}"`);
			expect(layout).toContain(`android:contentDescription="${description}"`);
			expect(readme).toContain(id);
			expect(readme).toContain(description);
		}
	});

	test("the manifest and the source use the package", () => {
		expect(readFileSync(join(FIXTURE_DIR, "AndroidManifest.xml"), "utf8")).toContain(`package="${FIXTURE_PACKAGE}"`);
		expect(readme).toContain(FIXTURE_PACKAGE);
	});
});
