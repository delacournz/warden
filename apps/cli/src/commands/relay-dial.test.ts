import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getHost, putHost } from "@delacour/warden-core/hosts/registry";
import { wardenHome } from "@delacour/warden-core/store";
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
