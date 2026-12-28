import { afterAll, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmdirSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { HostRecord } from "@delacour/warden-core/hosts/registry";
import { classifySshFailure, parseSshTarget, shellQuote, shellSplit, sshArgv } from "./ssh";

const host: HostRecord = {
	name: "mac",
	ssh: { user: "me", hostname: "mac.tail", port: 2222 },
	identity: "/k/id",
	addedAt: 0,
};

describe("parseSshTarget", () => {
	test("user@host:port, host, user@host", () => {
		expect(parseSshTarget("me@mac.tail:2222")).toEqual({
			success: true,
			data: { user: "me", hostname: "mac.tail", port: 2222 },
		});
		expect(parseSshTarget("mac")).toEqual({ success: true, data: { hostname: "mac" } });
		expect(parseSshTarget("me@10.0.0.2")).toEqual({ success: true, data: { user: "me", hostname: "10.0.0.2" } });
	});
	test("refuses an empty, option-looking or bad-port target", () => {
		for (const bad of ["", "-oProxyCommand=x", "me@", "a b", "me@mac:0", "me@mac:99999", "me@mac:x"]) {
			expect(parseSshTarget(bad).success).toBe(false);
		}
	});
});

describe("sshArgv", () => {
	// a temp home short enough for a socket under it: sshArgv makes `hosts/cm` there
	const home = mkdtempSync("/tmp/wsa-");
	afterAll(() => {
		for (const dir of [join(home, "hosts", "cm"), join(home, "hosts"), home]) if (existsSync(dir)) rmdirSync(dir);
	});

	test("strict pinned host key, batch mode, no agent / X11, no tty, keepalives, a control master", () => {
		const argv = sshArgv(host, ["warden", "version", "--json"], { home });
		expect(argv.slice(0, 1)).toEqual(["ssh"]);
		const opts = argv.join(" ");
		expect(opts).toContain("-o StrictHostKeyChecking=yes");
		expect(opts).toContain(`-o UserKnownHostsFile=${join(home, "hosts", "mac.known_hosts")}`);
		expect(opts).toContain("-o BatchMode=yes");
		expect(opts).toContain("-o ForwardAgent=no");
		expect(opts).toContain("-o ForwardX11=no");
		expect(opts).toContain("-o IdentitiesOnly=yes");
		expect(opts).toContain("-i /k/id");
		expect(opts).toContain("-o ControlMaster=auto");
		expect(opts).toContain("-o ControlPersist=60s");
		expect(opts).toContain("-o ServerAliveInterval=15");
		expect(argv).toContain("-T");
		expect(argv.slice(argv.indexOf("-p"), argv.indexOf("--"))).toEqual(["-p", "2222", "me@mac.tail"]);
		expect(argv.slice(argv.indexOf("--") + 1)).toEqual(["warden", "version", "--json"]);
	});

	test("one control master per key: setup's shell key never carries the granted key's calls", () => {
		const path = (argv: string[]) => argv.find((a) => a.startsWith("ControlPath="));
		const granted = path(sshArgv(host, [], { home }));
		const setupKey = path(sshArgv({ ...host, identity: "/k/setup" }, [], { home }));
		const { identity: _, ...bare } = host;
		const sshDefault = path(sshArgv(bare, [], { home }));
		expect(granted).toStartWith(`ControlPath=${join(home, "hosts", "cm")}/`);
		expect(granted).toMatch(/\/[0-9a-f]{16}$/);
		expect(new Set([granted, setupKey, sshDefault]).size).toBe(3);
		expect(path(sshArgv(host, [], { home }))).toBe(granted);
	});

	test("first contact accepts and pins a new host key, never a changed one", () => {
		const opts = sshArgv(host, [], { home, trustNew: true }).join(" ");
		expect(opts).toContain("-o StrictHostKeyChecking=accept-new");
	});

	test("proxy command and jump host", () => {
		const argv = sshArgv({ ...host, proxyCommand: "cloudflared access ssh --hostname %h", jump: "me@bastion" }, [], {
			home,
		});
		expect(argv).toContain("ProxyCommand=cloudflared access ssh --hostname %h");
		expect(argv[argv.indexOf("-J") + 1]).toBe("me@bastion");
	});

	test("forwards are passed through", () => {
		const argv = sshArgv(host, [], { home, forwards: ["-R", "8081:127.0.0.1:8081"] });
		expect(argv[argv.indexOf("-R") + 1]).toBe("8081:127.0.0.1:8081");
	});

	test("no control master when asked (a long-lived stdio channel)", () => {
		expect(sshArgv(host, [], { home, control: false }).join(" ")).not.toContain("ControlMaster");
	});

	test("arguments are quoted for the remote shell", () => {
		const argv = sshArgv(host, ["warden", "claim", "ios", "--label", "my run's"], { home });
		expect(argv.slice(argv.indexOf("--") + 1)).toEqual(["warden", "claim", "ios", "--label", "'my run'\\''s'"]);
	});
});

describe("sshArgv control socket path", () => {
	// short on purpose: it stands in for /tmp, and the socket under it must fit too
	const root = mkdtempSync("/tmp/wsk-");
	const uid = process.getuid?.() ?? 0;
	// every directory made here is empty once its children are gone: removed one by one, children first
	afterAll(() => {
		unlinkSync(join(root, "link", `warden-${uid}`));
		unlinkSync(join(root, "nodir", "hosts"));
		const made = [
			...["h/hosts/cm", "h/hosts", "h", `warden-${uid}`, `owner/warden-${uid + 1}`, "owner"],
			...[`mode/warden-${uid}`, "mode", "link", "target", "y".repeat(80), "nodir", "ro/hosts/cm", "ro/hosts", "ro", ""],
		];
		for (const dir of made.map((name) => join(root, name))) if (existsSync(dir)) rmdirSync(dir);
	});
	/** ssh appends `.<16 chars>` while it creates the socket, and macOS caps the whole path at 104 bytes. */
	const SSH_SUFFIX = 17;

	const controlPath = (opts: Parameters<typeof sshArgv>[2], record: HostRecord = host): string | undefined =>
		sshArgv(record, [], opts)
			.find((a) => a.startsWith("ControlPath="))
			?.slice("ControlPath=".length);
	const longHome = (length: number, fill = "x"): string => join(root, fill.repeat(length - root.length - 1));
	const sandbox = (name: string): string => {
		const dir = join(root, name);
		mkdirSync(dir);
		return dir;
	};

	test("a short home keeps the socket under hosts/cm", () => {
		const home = join(root, "h");
		expect(controlPath({ home, socketRoot: root })).toStartWith(`${home}/hosts/cm/`);
		expect(statSync(join(home, "hosts", "cm")).mode & 0o777).toBe(0o700);
	});

	test.each([80, 90])("a WARDEN_HOME of %i characters still gets a socket that fits", (length) => {
		const home = longHome(length);
		expect(home).toHaveLength(length);
		const path = controlPath({ home, socketRoot: root }) ?? "";
		expect(path).toStartWith(`${root}/warden-${uid}/`);
		expect(Buffer.byteLength(path) + SSH_SUFFIX).toBeLessThan(104);
		expect(statSync(join(root, `warden-${uid}`)).mode & 0o777).toBe(0o700);
	});

	test("the limit is counted in bytes, not characters", () => {
		const home = join(root, "é".repeat(30));
		expect(`${home}/hosts/cm/`.length + 16 + SSH_SUFFIX).toBeLessThan(104);
		expect(controlPath({ home, socketRoot: root })).toStartWith(`${root}/warden-${uid}/`);
	});

	test("in the shared fallback directory, each home and host has its own socket", () => {
		const a = controlPath({ home: longHome(80, "a"), socketRoot: root });
		const b = controlPath({ home: longHome(80, "b"), socketRoot: root });
		const other = controlPath({ home: longHome(80, "a"), socketRoot: root }, { ...host, name: "other" });
		expect(new Set([a, b, other]).size).toBe(3);
	});

	test("a fallback directory owned by someone else is refused: no control master", () => {
		const argv = sshArgv(host, [], { home: longHome(80), socketRoot: sandbox("owner"), uid: uid + 1 });
		expect(argv.join(" ")).not.toContain("ControlMaster");
		expect(argv.join(" ")).not.toContain("ControlPath");
	});

	test("a group or world writable fallback directory is refused", () => {
		const socketRoot = sandbox("mode");
		mkdirSync(join(socketRoot, `warden-${uid}`));
		chmodSync(join(socketRoot, `warden-${uid}`), 0o777);
		expect(controlPath({ home: longHome(80), socketRoot })).toBeUndefined();
	});

	test("a symlink in place of the fallback directory is refused", () => {
		const socketRoot = sandbox("link");
		symlinkSync(sandbox("target"), join(socketRoot, `warden-${uid}`));
		expect(controlPath({ home: longHome(80), socketRoot })).toBeUndefined();
	});

	test("a control directory that cannot be made: the connection is not shared", () => {
		const home = sandbox("nodir");
		// a file where the directory goes, so this holds for root too
		writeFileSync(join(home, "hosts"), "");
		const argv = sshArgv(host, [], { home, socketRoot: root }).join(" ");
		expect(argv).not.toContain("ControlMaster");
		expect(argv).not.toContain("ControlPath");
	});

	test.skipIf(uid === 0)("a control directory that cannot be written: the connection is not shared", () => {
		const home = sandbox("ro");
		mkdirSync(join(home, "hosts", "cm"), { recursive: true });
		chmodSync(join(home, "hosts", "cm"), 0o500);
		expect(controlPath({ home, socketRoot: root })).toBeUndefined();
	});

	test("no short enough place: no control master", () => {
		const socketRoot = sandbox("y".repeat(80));
		expect(controlPath({ home: longHome(80), socketRoot })).toBeUndefined();
	});
});

describe("shellQuote / shellSplit", () => {
	test("round trip", () => {
		const words = ["warden", "claim", "--label", "a b", "it's", "", 'x"y', "$HOME"];
		expect(shellSplit(words.map(shellQuote).join(" "))).toEqual({ success: true, data: words });
	});
	test("plain words stay unquoted", () => {
		expect(shellQuote("--json")).toBe("--json");
		expect(shellQuote("ios")).toBe("ios");
	});
	test("an unterminated quote is refused", () => {
		expect(shellSplit("warden 'x").success).toBe(false);
	});
	test("double quotes and backslashes", () => {
		expect(shellSplit('a "b c" d\\ e')).toEqual({ success: true, data: ["a", "b c", "d e"] });
	});
});

describe("classifySshFailure", () => {
	test("exit 255 with an auth or host-key message is HOST_AUTH", () => {
		expect(classifySshFailure(255, "me@mac: Permission denied (publickey).")).toBe("HOST_AUTH");
		expect(classifySshFailure(255, "Host key verification failed.")).toBe("HOST_AUTH");
		expect(classifySshFailure(255, "@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @")).toBe("HOST_AUTH");
	});
	test("any other exit 255 is HOST_UNREACHABLE", () => {
		expect(classifySshFailure(255, "ssh: connect to host mac port 22: Connection refused")).toBe("HOST_UNREACHABLE");
		expect(classifySshFailure(255, "")).toBe("HOST_UNREACHABLE");
	});
	test("another exit is the remote command's own", () => {
		expect(classifySshFailure(1, "Permission denied")).toBeUndefined();
		expect(classifySshFailure(0, "")).toBeUndefined();
	});
});

describe("sshArgv on a relayed host", () => {
	test("dials through warden __relay-dial with the command as is, never ssh", () => {
		const host = {
			name: "mini",
			ssh: { hostname: "relay" },
			relay: { apiUrl: "https://api.warden.co.nz", hostId: "h1", account: "work", organization: "o1" },
			addedAt: 1,
		};
		expect(
			sshArgv(host, ["warden", "claim", "ios", "--label", "a b"], { home: "/h", dialer: ["/w"], forwards: ["-t"] })
		).toEqual([
			"/w",
			"__relay-dial",
			"--api",
			"https://api.warden.co.nz",
			"--host-id",
			"h1",
			"--name",
			"mini",
			"--account",
			"work",
			"--organization",
			"o1",
			"--",
			"warden",
			"claim",
			"ios",
			"--label",
			"a b",
		]);
	});

	test("a Tailscale-only runner says so, and the argv holds no address or ticket", () => {
		const host = {
			name: "mini",
			ssh: { hostname: "relay" },
			relay: { apiUrl: "https://api.test", hostId: "h1", network: "tailnet" as const },
			addedAt: 1,
		};
		expect(sshArgv(host, ["warden", "ls"], { home: "/h", dialer: ["/w"] })).toEqual([
			...["/w", "__relay-dial", "--api", "https://api.test", "--host-id", "h1", "--name", "mini"],
			...["--network", "tailnet", "--", "warden", "ls"],
		]);
	});
});
