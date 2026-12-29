import { beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JsonValue, OrcaWorker, WorkspaceContext } from "../src/orca-api";
import { type OpenResult, REQUESTS, type Snapshot } from "../src/protocol";
import { buildPlugin } from "./build";

/** Git-ignored and reused by every run. Never `dist/plugin`: Orca may have that one loaded. */
const dir = join(import.meta.dir, "../dist/test");
const out = join(dir, "plugin");
const at = (name: string) => join(dir, name);
const read = (name: string) => readFileSync(join(out, name), "utf8");

/** Stand-ins for the two CLIs: `warden ls` prints leases.json, `orca emulator` keeps its one device in `attached`. */
function writeClis(): void {
	const script = (name: string, body: string) => {
		writeFileSync(at(name), `#!/bin/sh\ncd "${dir}"\n${body}\n`);
		chmodSync(at(name), 0o755);
	};
	script("warden", `case "$1" in version) echo '{"version":"1.0.0"}';; ls) cat leases.json;; esac`);
	script(
		"orca",
		`echo "$*" >> orca.log
case "$2" in
attach) printf '%s' "$3" > attached; echo '{"ok":true,"result":{"attached":true}}';;
kill) rm -f attached; echo '{"ok":true}';;
list) if [ -f attached ]; then echo "{\\"ok\\":true,\\"result\\":{\\"sessions\\":[{\\"deviceUdid\\":\\"$(cat attached)\\"}]}}"; else echo '{"ok":true,"result":{"sessions":[]}}'; fi;;
esac`
	);
}

const LEASE = {
	id: "l_1",
	state: "alive",
	resource: { kind: "device", platform: "android", id: "emulator-5554", name: "warden-pixel-1" },
	owner: { kind: "agent", sessionId: "s1" },
	heartbeatAt: Date.now(),
	ttlMs: 600_000,
};
const setLeases = (leases: unknown[]) => writeFileSync(at("leases.json"), JSON.stringify({ leases }));

function fakeOrca() {
	const handlers = new Map<string, (input: JsonValue | undefined) => unknown>();
	const store = new Map<string, JsonValue>();
	const status: unknown[] = [];
	const posted: string[] = [];
	const nothing = { dispose: () => undefined };
	const context: WorkspaceContext = { workspaceId: "ws1", branch: "main", displayName: "App" };
	const answers: Record<string, unknown> = {
		"workspace.readContext": context,
		"workspace.list": { workspaces: [{ id: "ws1", name: "App", path: dir, hostId: "local" }], truncated: false },
		"agents.list": { agents: [{ sessionId: "s1" }] },
	};
	const orca = {
		host: {
			call: async (method: string, params: unknown) => {
				if (method === "statusBar.update") status.push(params);
				return answers[method] ?? { ok: true };
			},
		},
		events: { on: () => nothing },
		panels: {
			handle: (name: string, handler: (input: JsonValue | undefined) => unknown) => {
				handlers.set(name, handler);
				return nothing;
			},
			post: (event: string) => posted.push(event),
		},
		storage: {
			get: async (key: string) => store.get(key) ?? null,
			set: async (key: string, value: JsonValue) => void store.set(key, value),
		},
		settings: {
			get: async () => ({ wardenPath: at("warden"), wardenHome: "", orcaPath: at("orca") }),
			onDidChange: () => nothing,
		},
		log: () => undefined,
	};
	return {
		orca: orca as unknown as OrcaWorker,
		request: async <T>(name: string, input?: JsonValue) => (await handlers.get(name)?.(input)) as T,
		status,
		posted,
	};
}

beforeAll(async () => {
	mkdirSync(dir, { recursive: true });
	for (const left of ["attached", "orca.log"]) rmSync(at(left), { force: true });
	writeClis();
	setLeases([LEASE]);
	await buildPlugin(out);
});

describe("the built plugin", () => {
	test("holds every file it names, and imports nothing but node", () => {
		const manifest = JSON.parse(read("orca-plugin.json")) as {
			main: string;
			contributes: { panels: { entry: string }[] };
		};
		const named = [manifest.main, ...manifest.contributes.panels.map((panel) => panel.entry)];
		const linked = [...read("panel.html").matchAll(/(?:src|href)="([^"]+)"/g)].map((match) => match[1] ?? "");
		expect(linked).toHaveLength(3);
		expect([...named, ...linked].filter((file) => !existsSync(join(out, file)))).toEqual([]);
		const imports = (file: string) => new Bun.Transpiler({ loader: "js" }).scanImports(read(file)).map((i) => i.path);
		const builtin = (path: string) => /^(node:|(child_process|fs|os|path|url|util)$)/.test(path);
		expect(imports("worker.mjs").filter((path) => !builtin(path))).toEqual([]);
		expect(imports("panel.js")).toEqual([]);
	});

	test("version matches package.json", () => {
		const { version } = JSON.parse(readFileSync(join(import.meta.dir, "../package.json"), "utf8")) as {
			version: string;
		};
		expect(JSON.parse(read("orca-plugin.json"))).toMatchObject({ version });
	});

	test("lists a leased device, opens it, and detaches it by itself once the lease is gone", async () => {
		const worker = (await import(join(out, "worker.mjs"))) as {
			default: (orca: OrcaWorker) => void | Promise<void>;
			deactivate: () => Promise<void>;
		};
		const { orca, request, status, posted } = fakeOrca();
		await worker.default(orca);
		try {
			const input = { workspaceId: "ws1", leaseId: "l_1" };
			expect(await request<Snapshot>(REQUESTS.snapshot, {})).toMatchObject({
				kind: "ready",
				devices: [{ leaseId: "l_1", tab: { kind: "closed" } }],
			});
			expect(status.at(-1)).toMatchObject({ id: "devices", text: "1 device", visible: true });

			expect(await request<OpenResult>(REQUESTS.open, { workspaceId: "ws1" })).toMatchObject({ success: false });
			expect(await request<OpenResult>(REQUESTS.open, input)).toEqual({ success: true, data: { input: "ready" } });
			expect(readFileSync(at("attached"), "utf8")).toBe("emulator-5554");

			setLeases([]);
			for (let i = 0; i < 60 && existsSync(at("attached")); i++) await Bun.sleep(100);
			expect(existsSync(at("attached"))).toBe(false);
			await Bun.sleep(1_000);
			expect(await request<Snapshot>(REQUESTS.snapshot, { workspaceId: "ws1" })).toMatchObject({
				devices: [],
				ended: [{ leaseId: "l_1", reason: "released", detach: "done" }],
			});
			expect(posted.length).toBeGreaterThan(0);
			expect(status.at(-1)).toMatchObject({ visible: false });
			expect(readFileSync(at("orca.log"), "utf8")).not.toMatch(/--focus|shutdown/);
		} finally {
			await worker.deactivate();
		}
	}, 20_000);
});
