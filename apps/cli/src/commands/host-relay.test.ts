import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getHost, putHost } from "@delacour/warden-core/hosts/registry";
import { openStore } from "@delacour/warden-core/store";
import { ENROLLMENT_META, uplinkTokenPath } from "../hosts/enroll-store";
import { POLICY_META } from "../hosts/policy";
import { startFakeHostsApi, startFakeRelay } from "../hosts/relay.testing";

const CLI = join(import.meta.dir, "..", "cli.ts");

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
});

function home(): string {
	const dir = mkdtempSync(join(tmpdir(), "whrelay-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function env(wardenHome: string, extra: Record<string, string>): Record<string, string | undefined> {
	return {
		PATH: process.env.PATH,
		HOME: wardenHome,
		WARDEN_HOME: wardenHome,
		WARDEN_BACKGROUND: "0",
		NO_COLOR: "1",
		...extra,
	};
}

async function warden(args: string[], e: Record<string, string | undefined>) {
	const proc = Bun.spawn([process.execPath, CLI, ...args], { env: e, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { code, stdout, stderr };
}

/** An enrolled runner home: the pin (org, relay) in the store and the credential file, as `warden host enroll` leaves them. */
function enrolledHome(relayUrl: string, credential: string): string {
	const dir = home();
	const store = openStore(join(dir, "warden.db"));
	store.setMeta(
		ENROLLMENT_META,
		JSON.stringify({ hostId: "h1", organizationId: "org-1", apiUrl: "https://api.test", relayUrl, enrolledAt: 1 })
	);
	store.close();
	const file = uplinkTokenPath({ WARDEN_HOME: dir });
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	writeFileSync(file, `${credential}\n`, { mode: 0o600 });
	return dir;
}

async function online(url: string): Promise<void> {
	for (let i = 0; i < 200; i++) {
		const res = await fetch(`${url}/v1/hosts`, { headers: { Authorization: "Bearer user-token" } });
		const [h] = (await res.json()) as { status: string }[];
		if (h?.status === "online") return;
		await Bun.sleep(50);
	}
	throw new Error("uplink never came up");
}

describe("warden host uplink ↔ host add --cloud (fake warden-api relay)", () => {
	test("the laptop adds the relayed host, reads its warden and runs an allowed command there", async () => {
		const relay = startFakeRelay({
			hostToken: "host-token",
			userToken: "user-token",
			name: "ci",
			expiresAt: 4_102_444_800_000,
			policy: { t: "policy", maxDevices: 3, maxMemPct: 90, maxCpuPct: null, exclusive: false },
		});
		cleanups.push(() => relay.stop());
		const hostHome = enrolledHome(relay.relayUrl, "host-token");
		// PATH holds only bun: no xcrun, adb, vm_stat or sysctl, so the first `stat` does not wait on this machine's
		// simulator and emulator inventory (a cold `xcrun simctl list` on a CI Mac outlasts the wait below)
		const uplink = Bun.spawn([process.execPath, CLI, "host", "uplink"], {
			env: env(hostHome, { PATH: dirname(process.execPath) }),
			stdout: "ignore",
			stderr: "pipe",
			stdin: "ignore",
		});
		cleanups.push(async () => {
			uplink.kill("SIGTERM");
			await uplink.exited;
		});
		await online(relay.url);
		for (let i = 0; i < 100 && !relay.hostFrames.some((f) => f.t === "stat"); i++) await Bun.sleep(50);
		expect(relay.hostFrames[0]?.t).toBe("hello");
		expect(relay.hostFrames.some((f) => f.t === "stat")).toBe(true);
		const stored = openStore(join(hostHome, "warden.db"));
		// the relay sends the policy while the runner sends its first `stat`: that `stat` does not mean the policy is stored
		for (let i = 0; i < 100 && stored.getMeta(POLICY_META) === undefined; i++) await Bun.sleep(50);
		expect(JSON.parse(stored.getMeta(POLICY_META) ?? "{}")).toMatchObject({ maxDevices: 3, maxMemPct: 90 });
		stored.close();

		const laptop = env(home(), { WARDEN_TOKEN: "user-token", WARDEN_API_URL: relay.url });
		const added = await warden(["host", "add", "ci", "--cloud", "--json"], laptop);
		expect(added.stderr).toBe("");
		expect(added.code).toBe(0);
		const body = JSON.parse(added.stdout) as { host: Record<string, unknown>; warden: string | null };
		expect(body.host).toMatchObject({ relay: { apiUrl: relay.url, hostId: "h1" }, expiresAt: 4_102_444_800_000 });
		expect(typeof body.warden).toBe("string");

		const ls = await warden(["host", "run", "ci", "--", "ls", "--json"], laptop);
		expect(ls.code).toBe(0);
		expect(JSON.parse(ls.stdout)).toMatchObject({ leases: [] });
		expect(relay.dials.some((cmd) => cmd.includes("ls"))).toBe(true);

		const dev = await warden(["host", "rm", "ci", "--json"], laptop);
		expect(dev.code).toBe(0);
	}, 60_000);

	test("an offline host is still recorded, with what to run there", async () => {
		const relay = startFakeRelay({ hostToken: "host-token", userToken: "user-token", name: "ci" });
		cleanups.push(() => relay.stop());
		const r = await warden(
			["host", "add", "ci", "--cloud"],
			env(home(), { WARDEN_TOKEN: "user-token", WARDEN_API_URL: relay.url })
		);
		expect(r.code).toBe(0);
		expect(r.stderr).toContain("offline: start its background service on that Mac (warden host service start)");
	});

	test("--cloud with ssh flags is refused, naming them", async () => {
		const r = await warden(["host", "add", "ci", "--cloud", "--ssh", "a@b"], env(home(), {}));
		expect(r.code).toBe(1);
		expect(r.stderr).toContain("drop --ssh");
	});

	test("the API and the relay on different origins: an unknown name is found, an old record is looked up again", async () => {
		const relay = startFakeRelay({ hostToken: "host-token", userToken: "user-token", name: "ci" });
		cleanups.push(() => relay.stop());
		const api = startFakeHostsApi({
			userToken: "user-token",
			hosts: () => [{ id: "h1", name: "ci", status: "online", version: null, relayUrl: relay.relayUrl }],
		});
		cleanups.push(() => api.stop());
		const hostHome = enrolledHome(relay.relayUrl, "host-token");
		const uplink = Bun.spawn([process.execPath, CLI, "host", "uplink"], {
			env: env(hostHome, {}),
			stdout: "ignore",
			stderr: "pipe",
			stdin: "ignore",
		});
		cleanups.push(async () => {
			uplink.kill("SIGTERM");
			await uplink.exited;
		});
		await online(relay.url);

		const laptopHome = home();
		const laptop = env(laptopHome, { WARDEN_TOKEN: "user-token", WARDEN_API_URL: api.url });
		const found = await warden(["host", "run", "ci", "--", "ls", "--json"], laptop);
		expect(found.stderr).toBe("");
		expect(found.code).toBe(0);
		expect(JSON.parse(found.stdout)).toMatchObject({ leases: [] });
		const readRecord = () => {
			const store = openStore(join(laptopHome, "warden.db"));
			const record = getHost(store, "ci");
			store.close();
			return record;
		};
		expect(readRecord()?.relay).toMatchObject({ apiUrl: api.url, hostId: "h1", relayUrl: relay.relayUrl });

		const store = openStore(join(laptopHome, "warden.db"));
		putHost(store, { name: "ci", ssh: { hostname: "relay" }, relay: { apiUrl: api.url, hostId: "h1" }, addedAt: 1 });
		store.close();
		const before = api.calls;
		const old = await warden(["host", "run", "ci", "--", "ls", "--json"], laptop);
		expect(old.code).toBe(0);
		expect(api.calls).toBe(before + 1);
		expect(readRecord()?.relay?.relayUrl).toBe(relay.relayUrl);

		const again = await warden(["host", "run", "ci", "--", "ls", "--json"], laptop);
		expect(again.code).toBe(0);
		expect(api.calls).toBe(before + 1);

		// the viewer's stream command (`__device-stream`) crosses the relay like any other: doctor's `stream` check
		const doctor = await warden(["host", "doctor", "ci", "--json"], laptop);
		const checks = (JSON.parse(doctor.stdout) as { checks: Array<{ name: string; detail: string }> }).checks;
		expect(checks.map((c) => c.name)).toEqual(["warden", "leases", "ios", "android", "stream"]);
		// the runner answered `doctor --json` itself; found or missing depends on the machine
		for (const c of checks.filter((c) => c.name === "ios" || c.name === "android")) {
			expect(c.detail).not.toContain("could not read the host's tools");
		}
		expect(relay.dials.some((cmd) => cmd.includes("__device-stream") && cmd.includes("--check"))).toBe(true);
	}, 60_000);
});

describe("relay failures on host run, host fetch and host doctor (fake relay refusing dials)", () => {
	type Refusal = { code: string; message: string };
	const kinds: Array<{ name: string; refuse: Refusal | "down"; exit: number; line: string }> = [
		{
			name: "no such runner",
			refuse: { code: "HOST_UNKNOWN", message: "no such host, or you may not use it" },
			exit: 15,
			line: "no such runner, or you do not have access",
		},
		{
			name: "access removed",
			refuse: { code: "HOST_ACCESS_REMOVED", message: "your access to this host was removed" },
			exit: 15,
			line: "no such runner, or you do not have access",
		},
		{
			name: "session expired",
			refuse: { code: "HOST_AUTH", message: "your session is not valid" },
			exit: 13,
			line: "your session has expired: run warden login",
		},
		{
			name: "offline",
			refuse: { code: "HOST_OFFLINE", message: "the host is offline" },
			exit: 12,
			line: "the runner is offline",
		},
		{
			name: "paused",
			refuse: { code: "HOST_PAUSED", message: "the host is paused by an organization admin" },
			exit: 12,
			line: "the runner is paused by an organization admin",
		},
		{ name: "relay unreachable", refuse: "down", exit: 12, line: "cannot reach the relay" },
	];
	const commands: Array<[string, string[]]> = [
		["host run", ["host", "run", "ci", "--", "version", "--json"]],
		["host fetch", ["host", "fetch", "ci", "perf", "20261220-120000-abcdef"]],
		["host doctor", ["host", "doctor", "ci"]],
	];

	for (const kind of kinds) {
		test(`${kind.name}: exit ${kind.exit}, the relay's line, never an ssh hint`, async () => {
			const relay = startFakeRelay({
				hostToken: "host-token",
				userToken: "user-token",
				name: "ci",
				...(kind.refuse === "down"
					? {}
					: { refuseDials: { t: "error" as const, code: kind.refuse.code as "RELAY", message: kind.refuse.message } }),
			});
			const relayUrl = relay.relayUrl;
			if (kind.refuse === "down") relay.stop();
			else cleanups.push(() => relay.stop());
			const dir = home();
			const store = openStore(join(dir, "warden.db"));
			putHost(store, {
				name: "ci",
				ssh: { hostname: "relay" },
				relay: { apiUrl: relay.url, hostId: "h1", relayUrl },
				addedAt: 1,
			});
			store.close();
			const laptop = env(dir, { WARDEN_TOKEN: "user-token", WARDEN_API_URL: relay.url });
			for (const [label, args] of commands) {
				const r = await warden(args, laptop);
				expect({ label, code: r.code }).toEqual({ label, code: kind.exit });
				expect(r.stderr).toContain(kind.line);
				expect(r.stderr).not.toContain("ssh");
				expect(r.stderr).not.toContain("sshd");
			}
		}, 60_000);
	}
});
