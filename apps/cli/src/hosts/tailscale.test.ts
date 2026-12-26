import { describe, expect, test } from "bun:test";
import type { Exec, ExecOptions } from "@delacour/warden-core/exec";
import { directPort, LAPTOP_TAILSCALE_BINARIES, TAILSCALE_BINARIES, tailnetIp, tailnetPath } from "./tailscale";

function answering(by: Record<string, { exitCode: number; stdout?: string }>) {
	const calls: { cmd: readonly string[]; opts: ExecOptions | undefined }[] = [];
	const exec: Exec = async (cmd, opts) => {
		calls.push({ cmd, opts });
		const r = by[cmd[0] ?? ""] ?? { exitCode: 127 };
		return { exitCode: r.exitCode, stdout: r.stdout ?? "", stderr: "" };
	};
	return { exec, calls };
}

const status = (ips: unknown, state = "Running"): string =>
	JSON.stringify({ Version: "1.106.7", BackendState: state, TailscaleIPs: ips, Self: {} }, null, 2);

describe("tailnetIp", () => {
	test("reads the IPv4 address and asks with a deadline", async () => {
		const stdout = status(["fd7a:115c:a1e0::1", "100.101.102.103"]);
		const h = answering({ tailscale: { exitCode: 0, stdout } });
		expect(await tailnetIp(h.exec)).toEqual({ kind: "up", ip: "100.101.102.103" });
		expect(h.calls[0]?.cmd).toEqual(["tailscale", "status", "--json", "--peers=false"]);
		expect(h.calls[0]?.opts?.timeoutMs).toBeGreaterThan(0);
		// the app's binary would open its window without this
		expect(h.calls[0]?.opts?.env).toEqual({ TAILSCALE_BE_CLI: "1" });
	});

	test("a bare PATH: tries where the CLI lives", async () => {
		const app = TAILSCALE_BINARIES[3];
		const h = answering({ [app]: { exitCode: 0, stdout: status(["100.64.0.1"]) } });
		expect(await tailnetIp(h.exec)).toEqual({ kind: "up", ip: "100.64.0.1" });
		expect(h.calls.map((c) => c.cmd[0])).toEqual([...TAILSCALE_BINARIES]);
	});

	test("down, not installed and too slow are told apart", async () => {
		expect(await tailnetIp(answering({ tailscale: { exitCode: 1 } }).exec)).toEqual({ kind: "down" });
		expect(await tailnetIp(answering({}).exec)).toEqual({ kind: "not-installed" });
		expect(await tailnetIp(answering({ tailscale: { exitCode: 143 } }).exec)).toEqual({ kind: "unknown" });
	});

	// `tailscale down` keeps the address, and the CLI still exits 0
	test.each(["Stopped", "NeedsLogin", "NoState", "Starting"])("%s is down, even with an address", async (state) => {
		const stdout = status(["100.101.102.103"], state);
		expect(await tailnetIp(answering({ tailscale: { exitCode: 0, stdout } }).exec)).toEqual({ kind: "down" });
	});

	test.each([
		[[]],
		[null],
		[["192.168.1.5"]],
		[["100.63.0.1"]],
		[["100.128.0.1"]],
		[["0.0.0.0"]],
		[["fd7a:115c:a1e0::1"]],
		[["runner", 7]],
	])("never takes %j for a tailnet address", async (ips) => {
		const stdout = status(ips);
		expect(await tailnetIp(answering({ tailscale: { exitCode: 0, stdout } }).exec)).toEqual({ kind: "down" });
	});

	test.each(["", "100.64.0.1\n", "null", "[]", "{}", '{"BackendState":7}'])(
		"an answer it cannot read (%j) says nothing about the tailnet",
		async (stdout) => {
			expect(await tailnetIp(answering({ tailscale: { exitCode: 0, stdout } }).exec)).toEqual({ kind: "unknown" });
		}
	);
});

test("WARDEN_DIRECT_PORT", () => {
	expect(directPort({})).toBe(47_600);
	expect(directPort({ WARDEN_DIRECT_PORT: "" })).toBe(47_600);
	expect(directPort({ WARDEN_DIRECT_PORT: "50000" })).toBe(50_000);
	for (const bad of ["0", "80", "65536", "4e4", "x", "-1"]) {
		expect(directPort({ WARDEN_DIRECT_PORT: bad })).toBeUndefined();
	}
});

describe("a laptop", () => {
	test("under WSL the Windows app answers", async () => {
		const h = answering({ "tailscale.exe": { exitCode: 0, stdout: status(["100.64.0.9"]).replaceAll("\n", "\r\n") } });
		expect(await tailnetIp(h.exec, LAPTOP_TAILSCALE_BINARIES)).toEqual({ kind: "up", ip: "100.64.0.9" });
	});

	test.each([
		["pong from mac (100.64.0.1) via 192.168.1.4:41641 in 3ms\n", 0, { kind: "direct" }],
		["pong from mac (100.64.0.1) via [2001:db8::1]:41641 in 3ms\n", 0, { kind: "direct" }],
		// what the real CLI does when only DERP answered: prints the pongs, then exits 1
		[
			"pong from mac (100.64.0.1) via DERP(lhr) in 19ms\ndirect connection not established\n",
			1,
			{ kind: "derp", region: "lhr" },
		],
		[
			"pong from mac (100.64.0.1) via DERP(syd) in 40ms\npong from mac (100.64.0.1) via 10.0.0.2:41641 in 2ms\n",
			0,
			{ kind: "direct" },
		],
		["no matching peer\n", 1, { kind: "unknown" }],
		["", 143, { kind: "unknown" }],
	] as const)("path from %j", async (stdout, exitCode, path) => {
		const h = answering({ tailscale: { exitCode, stdout } });
		expect(await tailnetPath(h.exec, "100.64.0.1")).toEqual(path);
		expect(h.calls[0]?.cmd.at(-1)).toBe("100.64.0.1");
	});

	test("no Tailscale CLI: the path is unknown", async () => {
		expect(await tailnetPath(answering({}).exec, "100.64.0.1")).toEqual({ kind: "unknown" });
	});
});
