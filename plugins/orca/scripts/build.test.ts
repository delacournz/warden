import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import type { JsonValue, OrcaWorker, WorkspaceContext } from "../src/orca-api";
import { type CloseResult, type OpenResult, REQUESTS, type Snapshot, type StartResult } from "../src/protocol";
import { buildPlugin } from "./build";

/** Git-ignored and reused by every run. Never `dist/plugin`: Orca may have that one loaded. */
const dir = join(import.meta.dir, "../dist/test");
const out = join(dir, "plugin");
const at = (name: string) => join(dir, name);
const read = (name: string) => readFileSync(join(out, name), "utf8");

/** Stands for the console port of an emulator that runs. */
const consolePort = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => undefined } });
const DEVICE = `emulator-${consolePort.port}`;

/**
 * Stand-ins for the two CLIs: `warden ls` prints leases.json, `claim` adds the lease in claimed.json with its label and
 * `release` empties the list; `orca emulator` keeps its one device in `attached`.
 */
function writeClis(): void {
	const script = (name: string, body: string) => {
		writeFileSync(at(name), `#!/bin/sh\ncd "${dir}"\n${body}\n`);
		chmodSync(at(name), 0o755);
	};
	script(
		"warden",
		`case "$1" in version|ls|queue) ;; *) echo "$* session=$WARDEN_SESSION_ID" >> warden.log;; esac
case "$1" in
version) echo '{"version":"1.0.0"}';;
ls) cat leases.json;;
queue) echo '{"queue":[]}';;
heartbeat) echo '{}';;
claim) sleep 0.4; sed "s/LABEL/$4/" claimed.json > leases.json; echo '{"leases":[{"leaseId":"l_2","udid":"${DEVICE}","name":"warden-pixel-2"}]}';;
release) echo '{"leases":[]}' > leases.json; echo '{"notes":[]}';;
esac`
	);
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
	resource: { kind: "device", platform: "android", id: DEVICE, name: "warden-pixel-1" },
	owner: { kind: "agent", sessionId: "s1" },
	heartbeatAt: Date.now(),
	ttlMs: 600_000,
};
const setLeases = (leases: unknown[]) => writeFileSync(at("leases.json"), JSON.stringify({ leases }));

const WORKSPACES = [
	{ id: "ws1", name: "App", path: dir, hostId: "local" },
	{ id: "identity:wt2:local:a1", name: "Bee", path: join(dir, "bee"), hostId: "local" },
	{ id: "identity:wt2:local:b2", name: "Cat", path: join(dir, "cat"), hostId: "local" },
];

function fakeOrca(agents: Record<string, string[]> = { ws1: ["s1"] }) {
	const handlers = new Map<string, (input: JsonValue | undefined) => unknown>();
	const store = new Map<string, JsonValue>();
	const status: unknown[] = [];
	const posted: string[] = [];
	const nothing = { dispose: () => undefined };
	const context: WorkspaceContext = { workspaceId: "ws1", branch: "main", displayName: "App" };
	const answers: Record<string, unknown> = {
		"workspace.readContext": context,
		"workspace.list": { workspaces: WORKSPACES, truncated: false },
	};
	const orca = {
		host: {
			call: async (method: string, params: unknown) => {
				if (method === "statusBar.update") status.push(params);
				if (method === "agents.list") {
					const { workspaceId } = params as { workspaceId: string };
					return { agents: (agents[workspaceId] ?? []).map((sessionId) => ({ sessionId })) };
				}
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

type Worker = { default: (orca: OrcaWorker) => void | Promise<void>; deactivate: () => Promise<void> };
const loadWorker = async () => (await import(join(out, "worker.mjs"))) as Worker;

async function until(met: () => boolean | Promise<boolean>, what: string): Promise<void> {
	for (let i = 0; i < 80; i++) {
		if (await met()) return;
		await Bun.sleep(100);
	}
	throw new Error(`never happened: ${what}`);
}

/** The built panel in a page of its own, talking to a worker's handlers as Orca's frame would. */
async function openPanel(request: <T>(name: string, input?: JsonValue) => Promise<T>) {
	const document = new Window().document as unknown as Document;
	const root = document.createElement("main");
	root.id = "root";
	const spoken = document.createElement("p");
	spoken.id = "spoken";
	document.body.append(root, spoken);
	const timers: ReturnType<typeof setInterval>[] = [];
	const { setInterval: realInterval } = globalThis;
	const listeners: ((payload: { context: WorkspaceContext | null }) => void)[] = [];
	const nothing = { dispose: () => undefined };
	Object.assign(globalThis, {
		document,
		HTMLElement: document.defaultView?.HTMLElement,
		setInterval: (run: () => void, ms: number) => {
			const timer = realInterval(run, ms);
			timers.push(timer);
			return timer;
		},
		orca: {
			on: (_: string, listener: (typeof listeners)[number]) => {
				listeners.push(listener);
				return nothing;
			},
			plugin: { request, on: () => nothing },
		},
	});
	await import(join(out, "panel.js"));
	globalThis.setInterval = realInterval;
	return {
		root,
		goTo: (workspaceId: string) => {
			for (const listener of listeners) listener({ context: { workspaceId, branch: "main", displayName: "x" } });
		},
		close: () => {
			for (const timer of timers) clearInterval(timer);
			for (const name of ["document", "HTMLElement", "orca"]) Reflect.deleteProperty(globalThis, name);
		},
	};
}

afterAll(() => consolePort.stop(true));

beforeAll(async () => {
	mkdirSync(dir, { recursive: true });
	for (const left of ["attached", "orca.log", "warden.log"]) rmSync(at(left), { force: true });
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
		expect(linked).toHaveLength(2);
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
		const worker = await loadWorker();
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
			expect(readFileSync(at("attached"), "utf8")).toBe(DEVICE);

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
			const calls = readFileSync(at("orca.log"), "utf8").trim().split("\n");
			expect(calls.filter((call) => call.includes("--focus"))).toEqual([
				expect.stringContaining(`emulator attach ${DEVICE}`),
			]);
			expect(calls.join()).not.toContain("shutdown");
			expect(existsSync(at("warden.log"))).toBe(false);
		} finally {
			await worker.deactivate();
		}
	}, 20_000);

	test("starts a device for the workspace's only agent, opens it, and stops it", async () => {
		const worker = await loadWorker();
		const { orca, request } = fakeOrca();
		setLeases([]);
		const started = { ...LEASE, id: "l_2", label: "LABEL", resource: { ...LEASE.resource, name: "warden-pixel-2" } };
		writeFileSync(at("claimed.json"), JSON.stringify({ leases: [started] }));
		await worker.default(orca);
		try {
			const input = { workspaceId: "ws1", platform: "android" };
			const snapshot = () => request<Snapshot>(REQUESTS.snapshot, { workspaceId: "ws1" });
			expect(await request<StartResult>(REQUESTS.start, { workspaceId: "ws1" })).toMatchObject({ success: false });
			await Promise.all([request(REQUESTS.start, input), request(REQUESTS.start, input)]);
			expect(await snapshot()).toMatchObject({ starts: [{ platform: "android", status: { kind: "starting" } }] });

			await until(async () => {
				const now = await snapshot();
				return now.kind === "ready" && now.devices[0]?.tab.kind === "open";
			}, "the started device is open");
			expect(await snapshot()).toMatchObject({ starts: [], devices: [{ leaseId: "l_2", startedHere: true }] });

			expect(await request<CloseResult>(REQUESTS.stop, { workspaceId: "ws1", leaseId: "l_2" })).toMatchObject({
				success: true,
			});
			expect(existsSync(at("attached"))).toBe(false);
			expect(await snapshot()).toMatchObject({ devices: [], starts: [], foreign: [] });
			const calls = readFileSync(at("warden.log"), "utf8").trim().split("\n");
			expect(calls.filter((call) => call.startsWith("claim"))).toEqual([
				expect.stringMatching(/^claim android --label orca-[0-9a-f]{8} --ttl 30m --json session=s1$/),
			]);
			expect(calls.filter((call) => call.startsWith("release"))).toEqual([
				expect.stringMatching(/^release l_2 --shutdown --json/),
			]);
		} finally {
			await worker.deactivate();
		}
	}, 20_000);

	test("the panel follows the workspace, and a lease claimed while it is open", async () => {
		const worker = await loadWorker();
		const { orca, request } = fakeOrca({ "identity:wt2:local:a1": ["s1"] });
		setLeases([]);
		await worker.default(orca);
		const panel = await openPanel(request);
		const shows = (text: string) => until(() => panel.root.textContent?.includes(text) === true, `"${text}" shows`);
		try {
			panel.goTo("identity:wt2:local:b2");
			await shows("CatNo device leased in this workspace");
			panel.goTo("identity:wt2:local:a1");
			await shows("BeeNo device leased in this workspace");
			setLeases([LEASE]);
			await shows("warden-pixel-1");
			panel.goTo("identity:wt2:local:b2");
			await shows("CatNo device leased in this workspace");
			expect(panel.root.textContent).not.toContain("warden-pixel-1");
			panel.goTo("identity:wt2:local:a1");
			await shows("warden-pixel-1");
		} finally {
			panel.close();
			await worker.deactivate();
		}
	}, 40_000);
});
