import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getHost, type HostRecord, type HostRelay, putHost } from "@delacour/warden-core/hosts/registry";
import { wardenHome } from "@delacour/warden-core/store";
import { startFakeHostsApi, startFakeRelay } from "../hosts/relay.testing";
import { showReplacedNote } from "../hosts/runner-replaced";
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

type Setup = {
	mint: Mint;
	tailscale: string;
	relay: "direct-only" | "runs";
	network?: "tailnet";
	/** `h1` is no longer a runner here; `GET /v1/hosts` lists these */
	replaced?: Record<string, unknown>[];
	organization?: string;
	/** another command moves the saved host to `h2` while this one is asking for the runners */
	movedMeanwhile?: true;
};

function setup(o: Setup) {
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
			const gone = o.replaced !== undefined && pathname.includes("/h1/");
			if (pathname === "/v1/hosts") {
				const relayUrl = `ws://127.0.0.1:${s.port}`;
				if (o.movedMeanwhile) save({ ...relay, hostId: "h2", runner: "mini", replaced: "h1" });
				return Response.json((o.replaced ?? []).map((h) => ({ relayUrl, ...h })));
			}
			if (pathname.endsWith("/dial")) {
				return s.upgrade(req, { data: { gone } }) ? undefined : new Response(null, { status: 400 });
			}
			if (gone) return Response.json({ success: false, error: "x", code: "HOST_NOT_FOUND" }, { status: 404 });
			return Response.json(o.mint.body, { status: o.mint.status });
		},
		websocket: {
			data: { gone: false },
			message: (ws, data) => {
				if (typeof data !== "string" || !data.includes('"open"')) return;
				if (ws.data.gone) return void ws.send(JSON.stringify({ t: "error", code: "HOST_UNKNOWN", message: "x" }));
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
	const relay: HostRelay = {
		apiUrl: api,
		hostId: "h1",
		runner: "mini",
		relayUrl: `ws://127.0.0.1:${server.port}`,
		...(o.network ? { network: o.network } : {}),
		...(o.organization ? { organization: o.organization } : {}),
	};
	const save = (r: HostRelay) => putHost(ctx.db, { name: "mini", ssh: { hostname: "relay" }, relay: r, addedAt: 1 });
	save(relay);
	const run = async () => {
		const org = o.organization ? ["--organization", o.organization] : [];
		const pinned = [
			"--api",
			api,
			"--host-id",
			"h1",
			"--name",
			"mini",
			"--relay-url",
			`ws://127.0.0.1:${server.port}`,
			...org,
		];
		const argv = ["__relay-dial", ...pinned, "--", "warden", "ls"];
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
	return {
		calls,
		run,
		network: () => getHost(ctx.db, "mini")?.relay?.network,
		/** what the next command on the host would say about it */
		note: () => {
			const from = ctx.stderr.length;
			showReplacedNote(ctx, "mini");
			return ctx.stderr.slice(from);
		},
		id: () => getHost(ctx.db, "mini")?.relay?.hostId,
	};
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

describe("warden __relay-dial and a runner enrolled again under its name", () => {
	const again = { id: "h2", name: "mini", status: "online" };
	const base = { mint: notDirect, tailscale: "exit 1", relay: "runs", organization: "org1" } as const;

	test("runs on the new runner, leaves the note for the command that shows it, and the next command goes straight there", async () => {
		const h = setup({ ...base, replaced: [again] });
		const first = await h.run();
		expect(first.code).toBe(4);
		// its stderr may be captured and dropped, so the parent says it (`showReplacedNote`)
		expect(first.text).not.toContain("enrolled again");
		expect(h.note()).toEqual(["mini was enrolled again: using the new runner"]);
		expect(first.text).not.toContain("relay[no-access]");
		expect(h.calls.map((c) => c.path)).toEqual(["/v1/hosts/h1/dial", "/v1/hosts", "/v1/hosts/h2/dial"]);
		expect(h.id()).toBe("h2");
		h.calls.length = 0;
		// `run` still passes the old id, as a long-running command would
		const next = await h.run();
		expect(next.code).toBe(4);
		expect(h.note()).toEqual([]);
		expect(h.calls.map((c) => c.path)).toEqual(["/v1/hosts/h2/dial"]);
	}, 20_000);

	test("from the relay to Tailscale only: never dials the new one through the relay", async () => {
		const h = setup({ ...base, mint: minted, replaced: [{ ...again, network: "tailnet" }] });
		expect((await h.run()).text).toContain("relay[tailnet-down]");
		expect(h.calls.map((c) => c.path)).toEqual(["/v1/hosts/h1/dial", "/v1/hosts", "/v1/hosts/h2/direct-tickets"]);
	}, 20_000);

	test("a Tailscale only runner that was replaced", async () => {
		const h = setup({ ...base, network: "tailnet", replaced: [again] });
		expect((await h.run()).code).toBe(4);
		expect(h.calls.map((c) => c.path)).toEqual(["/v1/hosts/h1/direct-tickets", "/v1/hosts", "/v1/hosts/h2/dial"]);
	}, 20_000);

	test("another command moved the saved host first: this one runs on the new runner too", async () => {
		const h = setup({ ...base, replaced: [again], movedMeanwhile: true });
		const r = await h.run();
		expect(r.text).not.toContain("relay[no-access]");
		expect(r.code).toBe(4);
		expect(h.calls.map((c) => c.path)).toEqual(["/v1/hosts/h1/dial", "/v1/hosts", "/v1/hosts/h2/dial"]);
	}, 20_000);

	test("no runner has the name now: the cause and the fix, from one listing", async () => {
		const h = setup({ ...base, replaced: [{ ...again, name: "studio" }] });
		const r = await h.run();
		expect(r.code).toBe(255);
		expect(r.text).toContain("relay[stale-record]: the runner this host record points to is gone");
		expect(r.text).toContain("run warden host rm mini to forget it");
		expect(h.calls.map((c) => c.path)).toEqual(["/v1/hosts/h1/dial", "/v1/hosts"]);
		expect(h.id()).toBe("h1");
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

	// these records are from before the runner's own name was kept, so nothing says which runner is meant now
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
		const same = await dialGone({ ...o, activeOrg: "org-1" });
		expect(same.stderr).not.toContain("WARDEN_ORG");
		expect(same.kept).toBe("h-old");
	}, 20_000);

	test("the runner is still listed: the plain no-access line", async () => {
		const r = await dialGone({ runners: [listed("h-old", "mini")], relayUrl: true });
		expect(r.stderr).toBe("relay[no-access]: no such runner, or you do not have access\n");
	}, 20_000);
});
