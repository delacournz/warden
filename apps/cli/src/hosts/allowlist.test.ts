import { describe, expect, test } from "bun:test";
import { checkHostCommand, REDACTED, redactArgv } from "./allowlist";

const ok = (line: string) => checkHostCommand(line);

describe("checkHostCommand", () => {
	test("the allowed subcommands with --json pass, without the leading warden", () => {
		expect(ok("warden version --json")).toEqual({
			success: true,
			data: { argv: ["version", "--json"], name: "version" },
		});
		expect(ok("warden claim ios --json --idempotency-key k1 --ttl 90s")).toMatchObject({
			success: true,
			data: { name: "claim", argv: ["claim", "ios", "--json", "--idempotency-key", "k1", "--ttl", "90s"] },
		});
		for (const line of [
			"warden heartbeat L1 L2 --json",
			"warden release L1 --json",
			"warden ls --json",
			"warden doctor --leases --json",
			"/Users/x/.local/bin/warden ls --json",
			"warden port claim --from 8091 --ttl 90s --json",
			"warden port release --lease P1 --json",
			"warden __host-tunnel --port 8091 --lease P1 --json",
		]) {
			expect(ok(line).success).toBe(true);
		}
	});

	test("__driver-serve needs no --json (stdout is the protocol)", () => {
		expect(ok("warden __driver-serve --lease L1")).toMatchObject({ success: true, data: { name: "__driver-serve" } });
	});

	test("__device-stream needs no --json (stdout is the stream's signalling) and takes its ICE flags", () => {
		expect(ok("warden __device-stream --lease L1 --ice lan --fps 60")).toMatchObject({
			success: true,
			data: { name: "__device-stream", argv: ["__device-stream", "--lease", "L1", "--ice", "lan", "--fps", "60"] },
		});
		expect(ok("warden __device-stream --check")).toMatchObject({ success: true });
		expect(ok("warden __device-stream --lease L1 --ice auto --ice-servers-stdin --watch")).toMatchObject({
			success: true,
			data: { argv: ["__device-stream", "--lease", "L1", "--ice", "auto", "--ice-servers-stdin", "--watch"] },
		});
		const servers = `'[{"urls":"turn:t.example:3478","username":"u","credential":"c"}]'`;
		const byo = ok(`warden __device-stream --lease L1 --ice-servers ${servers}`);
		expect(byo.success && byo.data.argv.at(-1)).toBe(
			'[{"urls":"turn:t.example:3478","username":"u","credential":"c"}]'
		);
		expect(ok("warden __device-stream --lease L1 --ice-servers $(cat creds)").success).toBe(false);
	});

	test("a refused --ice-servers value is never echoed (it holds TURN credentials)", () => {
		const r = ok(`warden __device-stream --lease L1 --ice-servers '[{"urls":"turn:t:3478","credential":"s3cr$t"}]'`);
		expect(r.success).toBe(false);
		expect(!r.success && r.error).toContain("--ice-servers");
		expect(!r.success && r.error).not.toContain("s3cr");
	});

	test("anything else is refused", () => {
		for (const line of [
			"",
			"bash",
			"sh -c 'rm -rf ~'",
			"warden",
			"warden gc --json",
			"warden host grant --key x --json",
			"warden sim delete --json",
			"warden claim ios",
			"warden doctor --fix --json",
			"warden doctor --fetch-helper --json",
			"warden release --session other --json",
			"warden heartbeat --session other --json",
			"warden release --all --json",
			"warden ls --json; rm -rf /",
			"warden 'ls",
			"warden __host-serve --key x",
			"warden port release 8091 --force --json",
			"warden port claim",
		]) {
			expect(ok(line).success).toBe(false);
		}
	});

	test("a refusal says which subcommands are allowed", () => {
		const r = ok("warden gc --json");
		expect(!r.success && r.error).toContain("not allowed");
		expect(!r.success && r.error).toContain("claim");
	});

	test("passthrough commands (warden host run): only their listed subcommands, --json optional", () => {
		for (const line of [
			"warden perf metrics --lease R1",
			"warden perf start --lease R1 --json",
			"warden golden ls",
			"warden golden ensure --json",
			"warden builds ls",
			"warden capacity",
			"warden queue --json",
			"warden __host-send --perf S1",
		]) {
			expect(ok(line).success).toBe(true);
		}
		for (const line of [
			"warden golden prune",
			"warden builds rm abc",
			"warden builds import /tmp/x.app",
			"warden builds",
			"warden perf start --udid U1",
			"warden perf start --claim",
			"warden perf start --lease R1 --allow-mutate-foreign",
		]) {
			expect(ok(line).success).toBe(false);
		}
		expect(ok("warden golden prune").success === false && ok("warden golden prune")).toMatchObject({
			error: expect.stringContaining("golden prune"),
		});
	});
});

describe("redactArgv", () => {
	test("hides the value of --ice-servers, as its own word or after =", () => {
		expect(
			redactArgv(["__device-stream", "--lease", "L1", "--ice-servers", '[{"credential":"c"}]', "--fps", "60"])
		).toEqual(["__device-stream", "--lease", "L1", "--ice-servers", REDACTED, "--fps", "60"]);
		expect(redactArgv(["__device-stream", '--ice-servers=[{"credential":"c"}]'])).toEqual([
			"__device-stream",
			`--ice-servers=${REDACTED}`,
		]);
	});

	test("a value split on whitespace (the raw ssh line) is hidden up to the next flag", () => {
		expect(
			redactArgv(["__device-stream", "--ice-servers", '[{"urls":', '"turn:t",', '"credential":"c"}]', "--fps", "60"])
		).toEqual(["__device-stream", "--ice-servers", REDACTED, "--fps", "60"]);
	});

	test("anything else is left alone", () => {
		expect(redactArgv(["claim", "ios", "--json"])).toEqual(["claim", "ios", "--json"]);
	});
});
