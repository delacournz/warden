import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getHost, type HostRecord, putHost } from "@delacour/warden-core/hosts/registry";
import { wardenHome } from "@delacour/warden-core/store";
import { startFakeHostsApi, startFakeRelay } from "../hosts/relay.testing";
import { sshArgv } from "../hosts/ssh";
import { type TestContext, testContext } from "../testing";

/**
 * `__relay-dial` as its own process, the way every command on a runner starts it, against a stand-in API that is the
 * relay too. `tailscale` on its PATH is a script, so no test touches this machine's tailnet.
 */

const CLI = join(import.meta.dir, "..", "cli.ts");
const TICKET = `wdt_${"p".repeat(43)}`;

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const c of cleanups.splice(0)) c();
});

type Mint = { status: number; body: Record<string, unknown> };

function setup(o: { mint: Mint; tailscale: string; relay: "direct-only" | "runs"; network?: "tailnet" }) {
	const calls: { path: string; auth: string | null; machine: string | null }[] = [];
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: (req, s) => {
			const { pathname } = new URL(req.url);
			calls.push({
				path: pathname,
				auth: req.headers.get("authorization"),
				machine: req.headers.get("x-warden-machine"),
			});
			if (pathname.endsWith("/dial")) return s.upgrade(req) ? undefined : new Response(null, { status: 400 });
			return Response.json(o.mint.body, { status: o.mint.status });
		},
		websocket: {
			message: (ws, data) => {
				if (typeof data !== "string" || !data.includes('"open"')) return;
				const refused = { t: "error", code: "HOST_DIRECT_ONLY", message: "x" };
				ws.send(JSON.stringify(o.relay === "runs" ? { t: "exit", code: 4 } : refused));
			},
		},
	});
	const ctx: TestContext = testContext([]);
	cleanups.push(() => {
		server.stop(true);
		ctx.cleanup();
	});
	const api = `http://127.0.0.1:${server.port}`;
	const bin = join(wardenHome(ctx.env), "fake-bin");
	mkdirSync(bin, { recursive: true });
	writeFileSync(join(bin, "tailscale"), `#!/bin/sh\n${o.tailscale}\n`);
	chmodSync(join(bin, "tailscale"), 0o755);
	const relay = {
		apiUrl: api,
		hostId: "h1",
		relayUrl: `ws://127.0.0.1:${server.port}`,
		...(o.network ? { network: o.network } : {}),
	};
	putHost(ctx.db, { name: "mini", ssh: { hostname: "relay" }, relay, addedAt: 1 });
	const run = async () => {
		const argv = ["__relay-dial", "--api", api, "--host-id", "h1", "--relay-url", relay.relayUrl, "--", "warden", "ls"];
		const proc = Bun.spawn([process.execPath, CLI, ...argv], {
			env: {
				HOME: wardenHome(ctx.env),
				WARDEN_HOME: wardenHome(ctx.env),
				PATH: `${bin}:/usr/bin:/bin`,
				WARDEN_API_URL: api,
				WARDEN_TOKEN: "sess-secret",
				WARDEN_TELEMETRY_DISABLED: "1",
				DO_NOT_TRACK: "1",
			},
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const [code, out, err] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);
		return { code, text: out + err };
	};
	return { calls, run, network: () => getHost(ctx.db, "mini")?.relay?.network };
}

const minted: Mint = {
	status: 200,
	body: {
		ticket: TICKET,
		directUrl: "ws://100.64.0.1:47600",
		expiresAt: new Date(Date.now() + 300_000).toISOString(),
	},
};
const notDirect: Mint = { status: 409, body: { success: false, error: "x", code: "HOST_NOT_DIRECT" } };

describe("warden __relay-dial and Tailscale-only runners", () => {
	test("Tailscale off here: fails with its line, and the relay is never dialled", async () => {
		const h = setup({ mint: minted, tailscale: "exit 1", relay: "runs", network: "tailnet" });
		const r = await h.run();
		expect(r.code).toBe(255);
		expect(r.text).toContain("relay[tailnet-down]: Tailscale is not connected on this computer");
		expect(h.calls.map((c) => c.path)).toEqual(["/v1/hosts/h1/direct-tickets"]);
		expect(h.calls[0]?.auth).toBe("Bearer sess-secret");
		expect(h.calls[0]?.machine).toMatch(/^[0-9a-f]{16}$/);
		expect(r.text).not.toContain("wdt_");
		expect(r.text).not.toContain("100.64.");
	}, 20_000);

	test("a runner set to Tailscale only since the last command: learned from the relay, then dialled direct", async () => {
		const h = setup({ mint: minted, tailscale: "exit 1", relay: "direct-only" });
		const r = await h.run();
		expect(r.text).toContain("relay[tailnet-down]");
		expect(h.calls.map((c) => c.path)).toEqual(["/v1/hosts/h1/dial", "/v1/hosts/h1/direct-tickets"]);
		// the same machine either way, so leases keep their owner
		expect(h.calls[0]?.machine).toBe(h.calls[1]?.machine ?? "");
		expect(h.network()).toBe("tailnet");
	}, 20_000);

	test("a runner that is back on the relay is dialled there, and that is remembered", async () => {
		const h = setup({ mint: notDirect, tailscale: "exit 1", relay: "runs", network: "tailnet" });
		expect((await h.run()).code).toBe(4);
		expect(h.calls.map((c) => c.path)).toEqual(["/v1/hosts/h1/direct-tickets", "/v1/hosts/h1/dial"]);
		expect(h.network()).toBeUndefined();
	}, 20_000);
});

describe("warden __relay-dial and a host record whose runner is gone", () => {
	const listed = (id: string, name: string) => ({
		id,
		name,
		status: "online",
		policy: { maxDevices: null, maxMemPct: null, maxCpuPct: null, exclusive: false },
		version: null,
	});

	/** `warden ls` on `mini`, recorded for `h-old`, on a relay that only knows `h-new`; `argv` is what a claim runs. */
	async function dialGone(o: { runners: unknown[]; relayUrl: boolean; organization?: string; activeOrg?: string }) {
		const relay = startFakeRelay({ hostToken: "host-token", userToken: "user-token", hostId: "h-new" });
		const api = startFakeHostsApi({ userToken: "user-token", hosts: () => o.runners });
		const ctx = testContext([]);
		cleanups.push(() => {
			relay.stop();
			api.stop();
			ctx.cleanup();
		});
		const host: HostRecord = {
			name: "mini",
			ssh: { hostname: "relay" },
			relay: {
				apiUrl: api.url,
				hostId: "h-old",
				...(o.relayUrl ? { relayUrl: relay.relayUrl } : {}),
				...(o.organization ? { organization: o.organization } : {}),
			},
			addedAt: 1,
		};
		putHost(ctx.db, host);
		const home = wardenHome(ctx.env);
		const proc = Bun.spawn(sshArgv(host, ["warden", "ls"], { home, dialer: [process.execPath, CLI] }), {
			env: {
				HOME: home,
				WARDEN_HOME: home,
				PATH: "/usr/bin:/bin",
				WARDEN_API_URL: api.url,
				WARDEN_TOKEN: "user-token",
				...(o.activeOrg ? { WARDEN_ORG: o.activeOrg } : {}),
				WARDEN_TELEMETRY_DISABLED: "1",
				DO_NOT_TRACK: "1",
			},
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
		return { code, stderr, dials: relay.dials, kept: getHost(ctx.db, "mini")?.relay?.hostId };
	}

	for (const relayUrl of [true, false]) {
		test(`a new runner has the name (record ${relayUrl ? "with" : "without"} a relay address): the cause and the fix, nothing dialled or moved`, async () => {
			const r = await dialGone({ runners: [listed("h-new", "mini")], relayUrl });
			expect(r.code).toBe(255);
			expect(r.stderr).toStartWith("relay[stale-record]: the runner this host record points to is gone");
			expect(r.stderr).toContain("run warden host rm mini, then try again");
			expect(r.dials).toEqual([]);
			expect(r.kept).toBe("h-old");
		}, 20_000);
	}

	test("a record of another organization than the one in use: the retry is told which", async () => {
		const o = { runners: [listed("h-new", "mini")], relayUrl: true, organization: "org-1" };
		expect((await dialGone({ ...o, activeOrg: "org-2" })).stderr).toContain("try again with WARDEN_ORG=org-1 set");
		expect((await dialGone({ ...o, activeOrg: "org-1" })).stderr).not.toContain("WARDEN_ORG");
	}, 20_000);

	test("the runner is still listed: the plain no-access line", async () => {
		const r = await dialGone({ runners: [listed("h-old", "mini")], relayUrl: true });
		expect(r.stderr).toBe("relay[no-access]: no such runner, or you do not have access\n");
	}, 20_000);
});
