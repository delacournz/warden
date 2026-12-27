import { describe, expect, test } from "bun:test";
import { BARE_ANDROID_PORT } from "./dev";
import {
	allowsBareAndroid,
	authorizedLine,
	BARE_ANDROID_LISTEN_PORT,
	isTunnelPort,
	keyComment,
	parseKeyComment,
	parsePublicKey,
	removeAuthorized,
	sshFingerprint,
	TUNNEL_PORTS,
	upsertAuthorized,
} from "./keys";
import { HOST_METRO_FROM } from "./tunnel";

// ssh-keygen -lf of this key prints SHA256:qXQu2Pm0mNLK3+EFAN/Ijit7QhdXjOkR6AN/8l4Ma3k
const PUB = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAh3L5LzY7nqH3e7x5e0RgK4mTj9cH0zU0bAx5Xh7m1y warden:m1:chris";

describe("parsePublicKey", () => {
	test("type, blob and comment", () => {
		expect(parsePublicKey(PUB)).toEqual({
			success: true,
			data: {
				type: "ssh-ed25519",
				blob: "AAAAC3NzaC1lZDI1NTE5AAAAIAh3L5LzY7nqH3e7x5e0RgK4mTj9cH0zU0bAx5Xh7m1y",
				comment: "warden:m1:chris",
			},
		});
	});
	test("refuses options, private keys and junk", () => {
		for (const bad of [
			"",
			'command="x" ssh-ed25519 AAAA',
			"-----BEGIN OPENSSH PRIVATE KEY-----",
			"ssh-ed25519 not*base64",
		]) {
			expect(parsePublicKey(bad).success).toBe(false);
		}
	});
});

describe("sshFingerprint", () => {
	test("SHA256 of the key blob, base64 without padding (ssh-keygen -l)", async () => {
		const parsed = parsePublicKey(PUB);
		if (!parsed.success) throw new Error(parsed.error);
		const expected = await (async () => {
			const proc = Bun.spawn(["ssh-keygen", "-lf", "-"], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
			proc.stdin.write(`${PUB}\n`);
			await proc.stdin.end();
			const out = await new Response(proc.stdout).text();
			return (await proc.exited) === 0 ? out.split(" ")[1] : undefined;
		})();
		const fp = sshFingerprint(parsed.data);
		expect(fp.startsWith("SHA256:")).toBe(true);
		if (expected !== undefined) expect(fp).toBe(expected);
	});
});

describe("key comments", () => {
	test("warden:<machineId>:<user> round trip", () => {
		expect(parseKeyComment(keyComment("m1", "chris"))).toEqual({ machineId: "m1", user: "chris" });
		expect(parseKeyComment("chris@laptop")).toBeUndefined();
		expect(parseKeyComment(undefined)).toBeUndefined();
	});
});

describe("authorized_keys", () => {
	const key = { type: "ssh-ed25519", blob: "AAAAkey1", comment: "warden:m1:chris" };
	const line = authorizedLine(["/Users/me/.local/bin/warden"], "SHA256:fp1", key);

	test("the line forces __host-serve, refuses every -L and lets -R listen only on the host's tunnel ports", () => {
		const listen = Array.from({ length: 32 }, (_, i) => `permitlisten="127.0.0.1:${8091 + i}"`).join(",");
		expect(line).toBe(
			`command="/Users/me/.local/bin/warden __host-serve --key SHA256:fp1",restrict,port-forwarding,permitopen="192.0.2.1:9",${listen} ssh-ed25519 AAAAkey1 warden:m1:chris`
		);
		expect(line).not.toContain("127.0.0.1:*");
		expect(line).not.toContain(":8081");
		expect(line.length).toBeLessThan(4096);
	});

	test("port 8081 is added only when the grant asks for a bare Android app's Metro", () => {
		const bare = authorizedLine(["/w"], "SHA256:fp1", key, { bareAndroid: true });
		expect(bare).toContain('permitlisten="127.0.0.1:8081",permitlisten="127.0.0.1:8091"');
		expect(allowsBareAndroid(bare)).toBe(true);
		expect(allowsBareAndroid(line)).toBe(false);
		// a line from before the ports were listed let every port in, 8081 among them, without being asked to
		expect(
			allowsBareAndroid(line.replace(/permitlisten="[^"]*"(,permitlisten="[^"]*")*/, 'permitlisten="127.0.0.1:*"'))
		).toBe(false);
	});

	test("the tunnel ports are the ones dev --host asks a host for", () => {
		expect(TUNNEL_PORTS.from).toBe(HOST_METRO_FROM);
		expect(BARE_ANDROID_LISTEN_PORT).toBe(BARE_ANDROID_PORT);
		expect([8090, 8091, 8122, 8123, 8081, 80, 47310].map(isTunnelPort)).toEqual([
			false,
			true,
			true,
			false,
			true,
			false,
			false,
		]);
	});

	test("a from-source warden is quoted inside the command", () => {
		expect(authorizedLine(["/opt/bun", "/src/my repo/cli.ts"], "SHA256:x", key)).toContain(
			"command=\"/opt/bun '/src/my repo/cli.ts' __host-serve --key SHA256:x\""
		);
	});

	test("upsert replaces the same key's line and keeps everything else", () => {
		const before = "ssh-rsa AAAAother me@x\n";
		const once = upsertAuthorized(before, key, line);
		expect(once).toBe(`${before}${line}\n`);
		const again = upsertAuthorized(once, key, line.replace("fp1", "fp2"));
		expect(again).toBe(`${before}${line.replace("fp1", "fp2")}\n`);
	});

	test("remove drops only that key's lines", () => {
		const text = `ssh-rsa AAAAother me@x\n${line}\n`;
		expect(removeAuthorized(text, "AAAAkey1")).toEqual({ text: "ssh-rsa AAAAother me@x\n", removed: 1 });
		expect(removeAuthorized(text, "AAAAnone").removed).toBe(0);
	});
});
