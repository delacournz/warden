import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getHost } from "@delacour/warden-core/hosts/registry";
import { createHostCommand } from "../commands/host";
import { type HostLoop, startHostLoop } from "./host-loop.testing";
import { parseJsonOutput, wardenJson } from "./remote";
import { sshdSkipReason } from "./sshd.testing";

/**
 * RSP-P1-01: does the warden served to a granted key (`host setup`, `host grant`) find the host's Android SDK?
 * sshd gives a forced command a bare env. Each rig below is built in `beforeAll`, so a broken rig fails the suite
 * instead of satisfying a `test.failing`. The served `doctor`'s `adb` row is the fake adb's marker only when warden
 * ran that SDK. Once RSP-P1-02 fixes a path, both its tests turn red: drop the "adb missing" one and make the
 * `test.failing` a plain `test`.
 */

const MARKER = "warden-fake-adb-marker";
const skip = sshdSkipReason(process.env) !== undefined;

type Row = { status: string; detail: string };

const loops: HostLoop[] = [];
afterAll(async () => {
	for (const loop of loops.splice(0)) await loop.stop();
});

function writeExecutable(path: string, script: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `#!/bin/sh\n${script}\n`);
	chmodSync(path, 0o755);
}

/**
 * A loop whose host warden cannot reach Xcode (a stub `xcrun`), so `doctor` asks this Mac about no device. Anything
 * run over ssh loses what this machine's shell startup files export: an Android SDK variable or `PATH` entry survives
 * only when it points inside the rig, so a fix that sets one in the forced command still reaches warden. A person on
 * the host (`onHost`) keeps the env they are given.
 */
async function startLoop(): Promise<HostLoop> {
	const loop = await startHostLoop();
	loops.push(loop);
	const rig = dirname(loop.wrapper);
	const stubs = join(rig, "stubs");
	writeExecutable(join(stubs, "xcrun"), "exit 1");
	const wrapper = readFileSync(loop.wrapper, "utf8");
	const env = [
		'if [ -n "$SSH_ORIGINAL_COMMAND" ]; then',
		`case "$ANDROID_HOME" in '${rig}'/*) ;; *) unset ANDROID_HOME ;; esac`,
		`case "$ANDROID_SDK_ROOT" in '${rig}'/*) ;; *) unset ANDROID_SDK_ROOT ;; esac`,
		"kept=",
		"old_ifs=$IFS; IFS=:",
		`for dir in $PATH; do case "$dir" in '${rig}'/*) kept="$kept$dir:" ;; esac; done`,
		"IFS=$old_ifs",
		'PATH="$kept"/usr/bin:/bin:/usr/sbin:/sbin',
		"fi",
		`PATH='${stubs}':"$PATH"; export PATH`,
	].join("\n");
	writeFileSync(loop.wrapper, wrapper.replace("#!/bin/sh\n", `#!/bin/sh\n${env}\n`));
	return loop;
}

function fakeSdk(sdk: string): string {
	writeExecutable(join(sdk, "platform-tools", "adb"), `echo ${MARKER}`);
	return sdk;
}

/** Run this checkout's warden on the host as a person there would, with `ANDROID_HOME` in their env. */
async function onHost(loop: HostLoop, sdk: string, args: string[]): Promise<{ exitCode: number; json: unknown }> {
	const proc = Bun.spawn([loop.wrapper, ...args], {
		env: { PATH: process.env.PATH, ANDROID_HOME: sdk },
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	const json = parseJsonOutput(stdout);
	if (json === undefined) throw new Error(`warden ${args.join(" ")} exited ${exitCode}: ${stderr}`);
	return { exitCode, json };
}

function adbRow(doctor: unknown): Row {
	const checks: unknown = typeof doctor === "object" && doctor !== null ? Reflect.get(doctor, "checks") : undefined;
	const row: unknown = Array.isArray(checks)
		? checks.find((c: unknown) => typeof c === "object" && c !== null && Reflect.get(c, "name") === "adb")
		: undefined;
	if (typeof row !== "object" || row === null) throw new Error(`no adb row in ${JSON.stringify(doctor)}`);
	return { status: String(Reflect.get(row, "status")), detail: String(Reflect.get(row, "detail")) };
}

describe.skipIf(skip)("the fake adb", () => {
	test("warden run with ANDROID_HOME finds it", async () => {
		const loop = await startLoop();
		const sdk = fakeSdk(join(dirname(loop.wrapper), "sdk"));
		const doctor = await onHost(loop, sdk, ["doctor", "--json"]);
		expect(adbRow(doctor.json)).toEqual({ status: "ok", detail: MARKER });
	}, 60_000);
});

describe.skipIf(skip)("Android tools on a host set up with `warden host setup` over ssh", () => {
	let served: Row;

	beforeAll(async () => {
		const loop = await startLoop();
		// the host's SDK, in its home's default place; the laptop's is elsewhere (and empty), so its value is no help
		const sdkDir = process.platform === "darwin" ? ["Library", "Android", "sdk"] : ["Android", "Sdk"];
		fakeSdk(join(loop.hostHome, ...sdkDir));
		loop.laptop.env.ANDROID_HOME = join(dirname(loop.wrapper), "laptop-sdk");
		for (const argv of [loop.addArgv, loop.setupArgv]) {
			loop.laptop.argv = argv;
			if ((await createHostCommand().run(loop.laptop)) !== 0) throw new Error(loop.laptop.stderr.join("\n"));
		}
		const record = getHost(loop.laptop.db, "loop");
		if (record === undefined) throw new Error("no host record");
		const doctor = await wardenJson(loop.laptop, record, ["doctor", "--json"]);
		if (!doctor.success) throw new Error(doctor.error);
		served = adbRow(doctor.data.json);
	}, 120_000);

	test("the served doctor reports adb missing", () => {
		expect(served.status).toBe("warn");
		expect(served.detail).toContain("adb not found");
	});

	test.failing("the served warden finds the host's adb (RSP-P1-02)", () => {
		expect(served.detail).toBe(MARKER);
	});
});

describe.skipIf(skip)("Android tools on a host granted with `warden host grant` by a person on it", () => {
	let served: Row;

	beforeAll(async () => {
		const loop = await startLoop();
		// not a default SDK place: only the env of the person who ran the grant names it
		const sdk = fakeSdk(join(dirname(loop.wrapper), "person-sdk"));
		const key = await loop.sshd.addClient({ forcedCommand: "false" });
		const granted = await onHost(loop, sdk, [
			"host",
			"grant",
			"--key",
			key.publicKey,
			"--machine",
			"laptop",
			"--user",
			"tester",
			"--warden",
			loop.wrapper,
			"--authorized-keys",
			join(loop.sshd.dir, "authorized_keys"),
			"--json",
		]);
		if (granted.exitCode !== 0) throw new Error(JSON.stringify(granted.json));
		const ran = Bun.spawn(loop.sshd.sshArgv(["doctor", "--json"], { identity: key }), {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr] = await Promise.all([new Response(ran.stdout).text(), new Response(ran.stderr).text()]);
		const json = parseJsonOutput(stdout);
		if (json === undefined) throw new Error(`doctor over the granted key exited ${await ran.exited}: ${stderr}`);
		served = adbRow(json);
	}, 120_000);

	test("the served doctor reports adb missing", () => {
		expect(served.status).toBe("warn");
		expect(served.detail).toContain("adb not found");
	});

	test.failing("the served warden finds the host's adb (RSP-P1-02)", () => {
		expect(served.detail).toBe(MARKER);
	});
});
