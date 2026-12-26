import { describe, expect, test } from "bun:test";
import type { Exec, ExecOptions } from "@delacour/warden-core/exec";
import { directPort, TAILSCALE_BINARIES, tailnetIp } from "./tailscale";

function answering(by: Record<string, { exitCode: number; stdout?: string }>) {
	const calls: { cmd: readonly string[]; opts: ExecOptions | undefined }[] = [];
	const exec: Exec = async (cmd, opts) => {
		calls.push({ cmd, opts });
		const r = by[cmd[0] ?? ""] ?? { exitCode: 127 };
		return { exitCode: r.exitCode, stdout: r.stdout ?? "", stderr: "" };
	};
	return { exec, calls };
}

describe("tailnetIp", () => {
	test("reads the first address and asks with a deadline", async () => {
		const h = answering({ tailscale: { exitCode: 0, stdout: "100.101.102.103\n" } });
		expect(await tailnetIp(h.exec)).toEqual({ kind: "up", ip: "100.101.102.103" });
		expect(h.calls[0]?.cmd).toEqual(["tailscale", "ip", "-4"]);
		expect(h.calls[0]?.opts?.timeoutMs).toBeGreaterThan(0);
		// the app's binary would open its window without this
		expect(h.calls[0]?.opts?.env).toEqual({ TAILSCALE_BE_CLI: "1" });
	});

	test("a bare PATH: tries where the CLI lives", async () => {
		const app = TAILSCALE_BINARIES[3];
		const h = answering({ [app]: { exitCode: 0, stdout: "100.64.0.1\n" } });
		expect(await tailnetIp(h.exec)).toEqual({ kind: "up", ip: "100.64.0.1" });
		expect(h.calls.map((c) => c.cmd[0])).toEqual([...TAILSCALE_BINARIES]);
	});

	test("down, not installed and too slow are told apart", async () => {
		expect(await tailnetIp(answering({ tailscale: { exitCode: 1 } }).exec)).toEqual({ kind: "down" });
		expect(await tailnetIp(answering({}).exec)).toEqual({ kind: "not-installed" });
		expect(await tailnetIp(answering({ tailscale: { exitCode: 143 } }).exec)).toEqual({ kind: "unknown" });
	});

	test.each(["", "192.168.1.5\n", "100.63.0.1\n", "100.128.0.1\n", "0.0.0.0\n", "fd7a:115c:a1e0::1\n", "runner\n"])(
		"never takes %j for a tailnet address",
		async (stdout) => {
			expect(await tailnetIp(answering({ tailscale: { exitCode: 0, stdout } }).exec)).toEqual({ kind: "down" });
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
