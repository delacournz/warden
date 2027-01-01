import { describe, expect, test } from "bun:test";
import type { CellId, CellResult } from "./matrix";
import { type Child, type Deps, type MatrixConfig, parseArgs, parseJson, type RunResult, runMatrix } from "./run";

const UDID = "SIM-UDID-1";
/** the device `dev --host` claims for itself */
const DEV_UDID = "SIM-UDID-2";

type Target =
	| { route: "ssh" }
	| { route: "relay" }
	| { route: "direct" }
	| Pick<Extract<MatrixConfig, { route: "host-add" }>, "route" | "hostAdd" | "proxyCommand">;
const PNG = new Uint8Array([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 1, 0, 0, 0, 2, 0,
]);

type Call = { argv: readonly string[]; env: Record<string, string>; cwd: string; words: string };

const ok = (json: unknown): RunResult => ({ code: 0, stdout: JSON.stringify(json, null, 2), stderr: "" });
const bad = (stderr: string): RunResult => ({ code: 1, stdout: "", stderr });

/** The warden subcommand words of an argv (`bun cli.ts claim ios …` → `claim ios …`), else the argv itself. */
function wordsOf(argv: readonly string[]): string {
	const cli = argv.findIndex((a) => a.endsWith("cli.ts") || a.endsWith("host-warden.ts"));
	return (cli === -1 ? argv : argv.slice(cli + 1)).join(" ");
}

function answer(words: string): RunResult {
	if (words.includes("status --json")) return ok({ BackendState: "Running", TailscaleIPs: ["100.101.102.103"] });
	if (words === "id -un") return { code: 0, stdout: "runner\n", stderr: "" };
	if (words.startsWith("host key")) return ok({ publicKey: "ssh-ed25519 LAPTOP c", identity: "/k" });
	if (words.startsWith("host add")) return ok({ host: { name: "loop" }, warden: "1.0.0" });
	if (words.startsWith("host doctor")) return ok({ ok: true, checks: [] });
	if (words.startsWith("host ls")) {
		return ok({ hosts: [{ name: "loop", ssh: { user: "runner", hostname: "127.0.0.1", port: 4022 }, addedAt: 1 }] });
	}
	if (words.startsWith("claim")) {
		return ok({ leases: [{ leaseId: "L1", remoteLeaseId: "R1", udid: UDID, name: "iPhone" }] });
	}
	if (words.startsWith("ui snapshot")) return ok({ data: { lines: ["welcome-title", "welcome-next"] } });
	if (words.startsWith("app ensure") && words.includes("--kind dev")) return ok({ hash: "fp1:dev", source: "cache" });
	if (words.startsWith("release")) return ok({ released: ["L1"], hostReleased: ["R1"] });
	if (words.includes("list devices booted")) return ok({ devices: {} });
	return ok({});
}

type Fake = {
	deps: Deps;
	config: MatrixConfig;
	calls: Call[];
	events: string[];
	files: Map<string, string>;
};

function fake(
	override: (words: string) => RunResult | undefined = () => undefined,
	target: Target = { route: "ssh" },
	platform: MatrixConfig["platform"] = "ios"
): Fake {
	const calls: Call[] = [];
	const events: string[] = [];
	const files = new Map<string, string>();
	let clock = 0;
	const child = (name: string, stdout: string): Child => {
		let done: (code: number) => void = () => {};
		const exited = new Promise<number>((resolve) => {
			done = resolve;
		});
		return {
			stdout: () => stdout,
			stderr: () => "",
			exitCode: () => undefined,
			exited,
			kill: () => {
				events.push(`kill ${name}`);
				done(0);
			},
		};
	};
	const deps: Deps = {
		async run(argv, opts) {
			const words = wordsOf(argv);
			calls.push({ argv, env: opts.env, cwd: opts.cwd, words });
			events.push(words.split(" ").slice(0, 2).join(" "));
			return override(words) ?? answer(words);
		},
		spawn(argv, opts) {
			const words = wordsOf(argv);
			calls.push({ argv, env: opts.env, cwd: opts.cwd, words });
			events.push(words.split(" ").slice(0, 2).join(" "));
			if (words.startsWith("host attach")) {
				return child("attach", JSON.stringify({ name: "loop", port: 4022, hostKey: "ssh-ed25519 HOST" }, null, 2));
			}
			if (words.startsWith("host uplink")) return child("uplink", "");
			if (words.startsWith("dev ios")) {
				return child("dev", JSON.stringify({ host: "loop", udid: DEV_UDID, leaseId: "L2", remotePort: 8091 }));
			}
			return child("view", JSON.stringify({ url: "http://127.0.0.1:5000/tok/" }));
		},
		async fetchBytes(url) {
			events.push(`fetch ${url}`);
			return { success: true, data: PNG };
		},
		relay: {
			start: ({ network }) => {
				events.push(network === undefined ? "relay start" : `relay start ${network}`);
				return {
					url: "http://127.0.0.1:6000",
					relayUrl: "ws://127.0.0.1:6000",
					hostId: "h1",
					connected: () => true,
					carriedBytes: () => (network === undefined ? 2048 : 0),
					stop: () => void events.push("relay stop"),
				};
			},
		},
		enroll: (home, pin) => void files.set(`${home}/enrollment`, JSON.stringify(pin)),
		async portOpen() {
			return false;
		},
		fs: {
			exists: (path) => files.has(path) || path === "/home/.warden/builds",
			read: (path) => files.get(path) ?? "",
			write: (path, data) => void files.set(path, typeof data === "string" ? data : `<${data.length} bytes>`),
			mkdir: () => {},
			chmod: () => {},
		},
		now: () => {
			clock += 5;
			return clock;
		},
		sleep: async () => {},
		log: () => {},
	};
	const config: MatrixConfig = {
		root: "/repo",
		workDir: "/work",
		bun: "/bin/bun",
		env: { PATH: "/usr/bin", WARDEN_BACKGROUND: "0", WARDEN_CAPACITY_HEADROOM_GB: "1", NPM_TOKEN: "secret" },
		seedBuilds: "/home/.warden/builds",
		platform,
		...target,
	};
	return { deps, config, calls, events, files };
}

const statuses = (cells: readonly CellResult[]) => Object.fromEntries(cells.map((c) => [c.id, c.status]));
const failed = (cells: readonly CellResult[]): CellId[] => cells.filter((c) => c.status === "fail").map((c) => c.id);
const find = (f: Fake, prefix: string): Call => {
	const call = f.calls.find((c) => c.words.startsWith(prefix));
	if (!call) throw new Error(`no call ${prefix}`);
	return call;
};

describe("runMatrix", () => {
	test("a healthy host passes every cell and releases before the sshd stops", async () => {
		const f = fake();
		const { cells, exitCode } = await runMatrix(f.deps, f.config);
		expect(failed(cells)).toEqual([]);
		expect(exitCode).toBe(0);
		expect(cells).toHaveLength(17);
		expect(f.events.indexOf("release L1")).toBeGreaterThan(f.events.indexOf("kill view"));
		expect(f.events.indexOf("kill attach")).toBeGreaterThan(f.events.indexOf("release L1"));
		expect(JSON.parse(f.files.get("/work/host-matrix.json") ?? "{}")).toMatchObject({ ok: true });
	});

	test("the two sides get their own WARDEN_HOME; only the laptop gets the shim; the keepalive stays on", async () => {
		const f = fake();
		await runMatrix(f.deps, f.config);
		const laptop = find(f, "claim").env;
		const host = find(f, "host attach").env;
		expect(laptop.WARDEN_HOME).toBe("/work/laptop");
		expect(host.WARDEN_HOME).toBe("/work/host");
		expect(laptop.PATH).toBe("/work/shim:/usr/bin");
		expect(host.PATH).toBe("/usr/bin");
		expect(laptop.WARDEN_BACKGROUND).toBeUndefined();
		expect(laptop.NPM_TOKEN).toBeUndefined();
		// a golden built in a throwaway home is thrown away with it
		expect(laptop.WARDEN_GOLDEN).toBe("0");
		expect(host.WARDEN_GOLDEN).toBe("0");
		expect(JSON.parse(f.files.get("/work/host/host-matrix-env.json") ?? "{}")).toMatchObject({
			restore: { WARDEN_CAPACITY_HEADROOM_GB: "1", WARDEN_GOLDEN: "0" },
			expect: { PATH: "/usr/bin" },
		});
		expect(f.files.get("/work/shim/xcrun")).toContain("exit 97");
	});

	test("argv: host add pins the key, the simulator build then the dev client are pushed, the view keeps the lease", async () => {
		const f = fake();
		await runMatrix(f.deps, f.config);
		expect(find(f, "host add").argv).toEqual(
			expect.arrayContaining(["--ssh", "runner@127.0.0.1:4022", "--host-key", "ssh-ed25519 HOST", "--granted"])
		);
		const pushes = f.calls.filter((c) => c.words.startsWith("app ensure"));
		expect(pushes.map((c) => c.words)).toEqual([
			"app ensure ios --lease L1 --kind simulator --json",
			// only the seeded cache: a build or a download here would hide that the workflow did not provide one
			"app ensure ios --lease L1 --kind dev --no-build --no-eas --json",
		]);
		// longer than the run's deadline: a CI owner has no pid, and the keepalive releases a lease gone stale
		expect(find(f, "claim").words).toContain("--ttl 60m");
		expect(find(f, "app ensure ios --lease L1 --kind simulator").cwd).toBe("/repo/apps/example");
		expect(find(f, "view L1").words).toContain("--keep");
		expect(f.events).toContain("fetch http://127.0.0.1:5000/tok/frame");
	});

	test("the spec drives the host's lease over ssh, not the laptop's", async () => {
		const f = fake();
		await runMatrix(f.deps, f.config);
		const spec = f.calls.find((c) => c.argv.includes("--preload"));
		const driver = JSON.parse(spec?.env.WARDEN_HOST_DRIVER ?? "[]") as string[];
		expect(driver[0]).toBe("ssh");
		expect(driver.join(" ")).toContain("__driver-serve --lease R1");
		expect(spec?.env).toMatchObject({ WARDEN_UDID: UDID, WARDEN_HOST: "loop", WARDEN_PLATFORM: "ios" });
		expect(spec?.cwd).toBe("/repo/apps/example");
	});

	test("a degraded first snapshot is retried with a relaunch", async () => {
		let looks = 0;
		const f = fake((w) => {
			if (!w.startsWith("ui snapshot")) return undefined;
			looks += 1;
			return looks === 1 ? ok({ data: { lines: [] } }) : undefined;
		});
		const { cells } = await runMatrix(f.deps, f.config);
		expect(statuses(cells)["ui-snapshot"]).toBe("pass");
		expect(f.calls.some((c) => c.words.startsWith("ui open") && c.words.includes("--relaunch"))).toBe(true);
		// no golden: the simulator is cold, and the CLI's 5 s default gives up on its accessibility service
		const snapshots = f.calls.filter((c) => c.words.startsWith("ui snapshot"));
		expect(snapshots.every((c) => c.words.includes("--timeout 60000"))).toBe(true);
	});

	test("a failed push names its cell, skips the drive, and still cleans up", async () => {
		const f = fake((w) => (w.includes("--kind simulator") ? bad("upload failed") : undefined));
		const { cells, exitCode } = await runMatrix(f.deps, f.config);
		expect(exitCode).toBe(1);
		expect(failed(cells)).toEqual(["app-simulator"]);
		expect(cells.find((c) => c.id === "app-simulator")?.detail).toContain("upload failed");
		expect(statuses(cells)).toMatchObject({
			"ui-open": "skipped",
			spec: "skipped",
			"app-dev": "skipped",
			release: "pass",
		});
		expect(f.events).toContain("kill attach");
	});

	test("the dev client is pushed after everything that drives the app: it replaces it under the same bundle id", async () => {
		const f = fake();
		const { cells } = await runMatrix(f.deps, f.config);
		const ids = cells.map((c) => c.id);
		for (const earlier of ["app-simulator", "ui-wait", "spec", "view-frame"] as const) {
			expect(ids.indexOf("app-dev")).toBeGreaterThan(ids.indexOf(earlier));
		}
		expect(ids.indexOf("app-dev")).toBeLessThan(ids.indexOf("release"));
		expect(cells.find((c) => c.id === "app-dev")).toMatchObject({ status: "pass", detail: "fp1:dev" });
		expect(find(f, "app ensure ios --lease L1 --kind dev").cwd).toBe("/repo/apps/example");
	});

	test("no cached dev client fails app-dev instead of skipping it, and the run still cleans up", async () => {
		const miss = "no build for fingerprint fp1:dev: EAS skipped; local build skipped (--no-build)";
		const f = fake((w) => (w.includes("--kind dev") ? bad(miss) : undefined));
		const { cells, exitCode } = await runMatrix(f.deps, f.config);
		expect(exitCode).toBe(1);
		expect(failed(cells)).toEqual(["app-dev"]);
		expect(cells.find((c) => c.id === "app-dev")?.detail).toContain(miss);
		expect(statuses(cells)).toMatchObject({ release: "pass", "attach-stop": "pass" });
	});

	test("app-dev fails when what was pushed is not a dev build", async () => {
		const f = fake((w) => (w.includes("--kind dev") ? ok({ hash: "fp1:base" }) : undefined));
		const { cells } = await runMatrix(f.deps, f.config);
		expect(failed(cells)).toEqual(["app-dev"]);
	});

	test("a host that answers no version is asked why: host add drops the served command's error", async () => {
		const why = "host-warden: host attach did not hand the served warden PATH, DEVELOPER_DIR";
		const f = fake((w) => {
			if (w.startsWith("host add")) return ok({ host: { name: "loop" }, warden: null });
			return w.startsWith("host doctor") ? bad(`warden host: loop: \`warden version\` exited 1: ${why}`) : undefined;
		});
		const { cells } = await runMatrix(f.deps, f.config);
		expect(failed(cells)).toEqual(["host-add"]);
		expect(cells.find((c) => c.id === "host-add")?.detail).toContain(why);
		expect(statuses(cells)).toMatchObject({ "host-doctor": "skipped", "attach-stop": "pass" });
	});

	test("a claim that fails releases whatever this run may hold, and stops the sshd", async () => {
		const f = fake((w) => (w.startsWith("claim") ? bad("QUEUE_TIMEOUT") : undefined));
		const { cells } = await runMatrix(f.deps, f.config);
		expect(f.calls.some((c) => c.words.startsWith("release --mine"))).toBe(true);
		expect(statuses(cells)).toMatchObject({ "device-gone": "skipped", "attach-stop": "pass" });
	});

	test("a laptop call naming the udid fails device-isolation; the known log config one does not", async () => {
		// the run resets the shim log at its start, so the fake writes it when the claim happens
		const leak = (line: string) => {
			const f = fake((w) => {
				if (w.startsWith("claim")) f.files.set("/work/shim-calls.log", line);
				return undefined;
			});
			return f;
		};
		const a = leak(`xcrun\tsimctl\tspawn\t${UDID}\tlog\tconfig\x1e`);
		const passed = await runMatrix(a.deps, a.config);
		expect(passed.cells.find((c) => c.id === "device-isolation")).toMatchObject({ status: "pass" });
		expect(passed.cells.find((c) => c.id === "device-isolation")?.detail).toContain("1 known");

		const b = leak(`xcrun\tsimctl\tinstall\t${UDID}\tx.app\x1e`);
		const caught = await runMatrix(b.deps, b.config);
		expect(failed(caught.cells)).toEqual(["device-isolation"]);
	});

	test("a device still booted after release fails device-gone", async () => {
		const f = fake((w) => (w.includes("list devices booted") ? ok({ devices: { ios: [{ udid: UDID }] } }) : undefined));
		const { cells } = await runMatrix(f.deps, f.config);
		expect(failed(cells)).toEqual(["device-gone"]);
	});

	test("an abort stops the matrix but releases and stops the sshd", async () => {
		const controller = new AbortController();
		const f = fake((w) => {
			if (w.startsWith("claim")) controller.abort();
			return undefined;
		});
		const { cells, exitCode } = await runMatrix(f.deps, { ...f.config, signal: controller.signal });
		expect(exitCode).toBe(1);
		expect(statuses(cells)).toMatchObject({ "app-simulator": "skipped", release: "pass", "attach-stop": "pass" });
	});
});

describe("runMatrix over the relay", () => {
	const relayed = (override?: (words: string) => RunResult | undefined) => fake(override, { route: "relay" });

	test("runs every ssh cell plus dev --host, and stops the uplink before the relay", async () => {
		const ssh = fake();
		const over = relayed();
		const plain = await runMatrix(ssh.deps, ssh.config);
		const { cells, exitCode } = await runMatrix(over.deps, over.config);
		expect(failed(cells)).toEqual([]);
		expect(exitCode).toBe(0);
		expect(cells.map((c): string => c.id).filter((id) => id !== "dev-metro" && id !== "relay-bytes")).toEqual(
			plain.cells.map((c): string => c.id)
		);
		expect(plain.cells.map((c) => c.id)).not.toContain("dev-metro");
		expect(over.events.indexOf("kill uplink")).toBeGreaterThan(over.events.indexOf("release L1"));
		expect(over.events.indexOf("relay stop")).toBeGreaterThan(over.events.indexOf("kill uplink"));
	});

	test("the host is enrolled to the fake relay and the laptop adds it with --cloud, no sshd", async () => {
		const f = relayed();
		await runMatrix(f.deps, f.config);
		expect(JSON.parse(f.files.get("/work/host/enrollment") ?? "{}")).toMatchObject({
			hostId: "h1",
			relayUrl: "ws://127.0.0.1:6000",
			apiUrl: "http://127.0.0.1:6000",
			organizationId: "org-1",
		});
		expect(find(f, "host add").words).toBe("host add loop --cloud --host-id h1 --json");
		expect(find(f, "host add").env).toMatchObject({ WARDEN_API_URL: "http://127.0.0.1:6000" });
		expect(find(f, "host add").env.WARDEN_TOKEN).toBeDefined();
		expect(find(f, "host uplink").env.WARDEN_HOME).toBe("/work/host");
		// names its own work dir, so the CI leftover check of one leg cannot match another leg's uplink
		expect(find(f, "host uplink").words).toBe("host uplink --token-file /work/host/hosts/uplink.token");
		expect(f.calls.some((c) => c.words.startsWith("host attach") || c.words.startsWith("host key"))).toBe(false);
	});

	test("the spec's driver dials the relay with the CLI, not this script", async () => {
		const f = relayed((w) =>
			w.startsWith("host ls")
				? ok({
						hosts: [
							{
								name: "loop",
								ssh: { hostname: "relay" },
								relay: { apiUrl: "http://127.0.0.1:6000", hostId: "h1" },
								addedAt: 1,
							},
						],
					})
				: undefined
		);
		await runMatrix(f.deps, f.config);
		const spec = f.calls.find((c) => c.argv.includes("--preload"));
		const driver = JSON.parse(spec?.env.WARDEN_HOST_DRIVER ?? "[]") as string[];
		expect(driver.slice(0, 3)).toEqual(["/bin/bun", "/repo/apps/cli/src/cli.ts", "__relay-dial"]);
		expect(driver.join(" ")).toContain("__driver-serve --lease R1");
	});

	test("dev --host passes once the app there shows what Metro here serves, then stops and shuts its device down", async () => {
		const f = relayed();
		const { cells } = await runMatrix(f.deps, f.config);
		expect(statuses(cells)["dev-metro"]).toBe("pass");
		// the cached dev client only, as app-dev
		expect(find(f, "dev ios").words).toBe("dev ios --host loop --no-build --no-eas --json");
		expect(find(f, "dev ios").cwd).toBe("/repo/apps/example");
		expect(find(f, "ui wait id=welcome-next --timeout 120000 --lease L2").env.WARDEN_HOME).toBe("/work/laptop");
		const shut = f.calls.find((c) => c.argv.includes("shutdown") && c.argv.includes(DEV_UDID));
		expect(shut?.env.WARDEN_HOME).toBe("/work/host");
		expect(f.events.indexOf("release L1")).toBeGreaterThan(f.events.indexOf("kill dev"));
	});

	test("an app that never shows its first screen fails dev-metro, and the session is still stopped", async () => {
		const f = relayed((w) => (w.includes("--lease L2") ? bad("no match") : undefined));
		const { cells } = await runMatrix(f.deps, f.config);
		expect(failed(cells)).toEqual(["dev-metro"]);
		expect(f.events).toContain("kill dev");
		expect(f.calls.some((c) => c.argv.includes("shutdown") && c.argv.includes(DEV_UDID))).toBe(true);
	});

	test("dev --host that exits before the app is pointed fails dev-metro with what it said", async () => {
		const f = relayed();
		const spawn = f.deps.spawn;
		f.deps.spawn = (argv, opts) => {
			const child = spawn(argv, opts);
			if (!argv.includes("dev")) return child;
			return { ...child, stdout: () => "", stderr: () => "metro did not start", exitCode: () => 1 };
		};
		const { cells } = await runMatrix(f.deps, f.config);
		expect(failed(cells)).toEqual(["dev-metro"]);
		expect(cells.find((c) => c.id === "dev-metro")?.detail).toContain("metro did not start");
	});

	test("an uplink that exits before connecting fails attach and still stops the relay", async () => {
		const f = relayed();
		const spawn = f.deps.spawn;
		f.deps.spawn = (argv, opts) => {
			const child = spawn(argv, opts);
			return argv.includes("uplink") ? { ...child, exitCode: () => 1, stderr: () => "not starting" } : child;
		};
		const start = f.deps.relay.start;
		f.deps.relay = { start: (o) => ({ ...start(o), connected: () => false }) };
		const { cells } = await runMatrix(f.deps, f.config);
		expect(failed(cells)).toEqual(["attach"]);
		expect(cells.find((c) => c.id === "attach")?.detail).toContain("not starting");
		expect(f.events).toContain("relay stop");
	});
});

describe("runMatrix straight over the tailnet", () => {
	const direct = (override?: (words: string) => RunResult | undefined) => fake(override, { route: "direct" });

	test("runs every relayed cell against a Tailscale-only runner, on a port of its own", async () => {
		const over = fake(undefined, { route: "relay" });
		const f = direct();
		const relayed = await runMatrix(over.deps, over.config);
		const { cells, exitCode } = await runMatrix(f.deps, f.config);
		expect(failed(cells)).toEqual([]);
		expect(exitCode).toBe(0);
		expect(cells.map((c) => c.id)).toEqual(relayed.cells.map((c) => c.id));
		expect(f.events).toContain("relay start tailnet");
		// a real Tailscale-only runner on this Mac holds the default one
		expect(find(f, "host uplink").env.WARDEN_DIRECT_PORT).toBe("47610");
		expect(find(over, "host uplink").env.WARDEN_DIRECT_PORT).toBeUndefined();
	});

	test("a byte through the relay fails it; none through it fails the relay route", async () => {
		for (const [route, bytes] of [
			["direct", 1],
			["relay", 0],
		] as const) {
			const f = fake(undefined, { route });
			const start = f.deps.relay.start;
			f.deps.relay = { start: (o) => ({ ...start(o), carriedBytes: () => bytes }) };
			const { cells } = await runMatrix(f.deps, f.config);
			expect(failed(cells)).toEqual(["relay-bytes"]);
		}
	});

	test("nothing claimed proves nothing about the relay", async () => {
		const f = direct((w) => (w.startsWith("claim") ? bad("QUEUE_TIMEOUT") : undefined));
		const { cells } = await runMatrix(f.deps, f.config);
		expect(statuses(cells)["relay-bytes"]).toBe("skipped");
	});

	test("off a tailnet every cell is skipped, the run is green and nothing is started", async () => {
		const stopped = ok({ BackendState: "Stopped", TailscaleIPs: ["100.101.102.103"] });
		const f = direct((w) => (w.includes("status --json") ? stopped : undefined));
		const { cells, exitCode } = await runMatrix(f.deps, f.config);
		expect(exitCode).toBe(0);
		expect(cells.every((c) => c.status === "skipped" && c.detail?.includes("tailnet"))).toBe(true);
		expect(f.calls.some((c) => c.words.startsWith("host "))).toBe(false);
	});
});

describe("runMatrix on Android", () => {
	const SDK = "/sdk/emulator/emulator";
	const android = (override: (words: string) => RunResult | undefined = () => undefined) => {
		const f = fake(
			(w) => {
				const answered = override(w);
				if (answered) return answered;
				if (w === `${SDK} -list-avds`) return { code: 0, stdout: "INFO    | x\nPixel_8\n", stderr: "" };
				if (w.startsWith("claim")) {
					return ok({ leases: [{ leaseId: "L1", remoteLeaseId: "R1", udid: "emulator-5554", name: "Pixel 8" }] });
				}
				if (w.endsWith("adb devices")) return { code: 0, stdout: "List of devices attached\n", stderr: "" };
				return undefined;
			},
			{ route: "ssh" },
			"android"
		);
		f.config.env.ANDROID_HOME = "/sdk";
		f.files.set(SDK, "");
		return f;
	};

	test("claims an emulator, pushes the cached APK, snapshots and releases", async () => {
		const f = android();
		const { cells, exitCode } = await runMatrix(f.deps, f.config);
		expect(failed(cells)).toEqual([]);
		expect(exitCode).toBe(0);
		expect(cells.map((c) => c.id)).toEqual([
			"host-key",
			"attach",
			"host-add",
			"host-doctor",
			"claim",
			"app-install",
			"ui-open",
			"ui-snapshot",
			"release",
			"device-isolation",
			"device-gone",
			"attach-stop",
		]);
		expect(find(f, "claim").words).toStartWith("claim android --host loop");
		expect(find(f, "app ensure").words).toBe("app ensure android --lease L1 --kind release --no-build --no-eas --json");
	});

	test("the laptop's adb is the logging shim: no SDK variable points past it, and the host keeps them", async () => {
		const f = android();
		await runMatrix(f.deps, f.config);
		expect(find(f, "claim").env.ANDROID_HOME).toBeUndefined();
		expect(find(f, "host attach").env.ANDROID_HOME).toBe("/sdk");
		expect(f.files.get("/work/shim/adb")).toContain("/sdk/platform-tools/adb");
	});

	test("a host that reports no adb or emulator fails host-doctor", async () => {
		const f = android((w) =>
			w.startsWith("host doctor")
				? ok({ ok: true, checks: [{ name: "android", ok: true, warning: true, detail: "adb not found" }] })
				: undefined
		);
		const { cells } = await runMatrix(f.deps, f.config);
		expect(failed(cells)).toEqual(["host-doctor"]);
		expect(cells.find((c) => c.id === "host-doctor")?.detail).toContain("adb not found");
	});

	// the workflow kills whatever answers to the serial in this file: a console port that the next emulator may reuse
	test("an emulator seen gone is forgotten; one still listed keeps its serial for the leftover check", async () => {
		const gone = android();
		await runMatrix(gone.deps, gone.config);
		expect(gone.files.get("/work/claimed-udid")).toBe("");

		const left = android((w) =>
			w.endsWith("adb devices") ? { code: 0, stdout: "emulator-5554\tdevice\n", stderr: "" } : undefined
		);
		await runMatrix(left.deps, left.config);
		expect(left.files.get("/work/claimed-udid")).toBe("emulator-5554");
	});

	test("an emulator still listed after release fails device-gone", async () => {
		const f = android((w) =>
			w.endsWith("adb devices") ? { code: 0, stdout: "emulator-5554\tdevice\n", stderr: "" } : undefined
		);
		const { cells } = await runMatrix(f.deps, f.config);
		expect(failed(cells)).toEqual(["device-gone"]);
	});

	test("with no SDK or no AVD every cell is skipped, the run is green and nothing is started", async () => {
		const noSdk = android();
		noSdk.files.delete(SDK);
		const noAvd = android((w) => (w.endsWith("-list-avds") ? { code: 0, stdout: "\n", stderr: "" } : undefined));
		for (const [f, why] of [
			[noSdk, "no Android SDK"],
			[noAvd, "no AVD"],
		] as const) {
			const { cells, exitCode } = await runMatrix(f.deps, f.config);
			expect(exitCode).toBe(0);
			expect(cells.every((c) => c.status === "skipped" && c.detail?.includes(why))).toBe(true);
			expect(f.calls.some((c) => c.words.startsWith("host "))).toBe(false);
		}
	});
});

describe("runMatrix against a host on another machine", () => {
	const remote = () =>
		fake(
			(w) =>
				w.startsWith("host ls")
					? ok({ hosts: [{ name: "ci", ssh: { user: "runner", hostname: "100.64.0.1", port: 2222 }, addedAt: 1 }] })
					: undefined,
			{
				route: "host-add",
				hostAdd: { name: "ci", args: ["--ssh", "runner@100.64.0.1:2222", "--host-key", "k", "--granted"] },
				proxyCommand: "tailscale nc %h %p",
			}
		);

	test("adds the given host through the proxy and drives it, starting and checking nothing on this machine", async () => {
		const f = remote();
		const { cells, exitCode } = await runMatrix(f.deps, f.config);
		expect(failed(cells)).toEqual([]);
		expect(exitCode).toBe(0);
		expect(find(f, "host add").words).toBe(
			"host add ci --ssh runner@100.64.0.1:2222 --host-key k --granted --proxy-command tailscale nc %h %p --json"
		);
		const ids = cells.map((c) => c.id);
		for (const local of ["attach", "attach-stop", "device-gone", "app-dev"] as const) expect(ids).not.toContain(local);
		expect(ids).toEqual(expect.arrayContaining(["claim", "app-simulator", "spec", "view-frame", "release"]));
		expect(find(f, "claim").words).toContain("--host ci --wait 20m");
	});

	test("a host of another name that answers no version is the one asked why", async () => {
		const f = remote();
		const run = f.deps.run;
		f.deps.run = async (argv, opts) => {
			const result = await run(argv, opts);
			return argv.includes("add") ? ok({ host: { name: "ci" }, warden: null }) : result;
		};
		await runMatrix(f.deps, f.config);
		expect(find(f, "host doctor").words).toBe("host doctor ci --json");
	});
});

describe("parseArgs", () => {
	test("takes a platform and a host add line, which fixes the route", () => {
		expect(parseArgs(["--work", "/w", "--platform", "android"])).toMatchObject({ data: { platform: "android" } });
		const line = "warden host add ci --ssh a@b --host-key k --granted";
		expect(parseArgs(["--work", "/w", "--host-add", line, "--proxy-command", "nc %h %p"])).toMatchObject({
			data: { route: "host-add", hostAdd: { name: "ci" }, proxyCommand: "nc %h %p" },
		});
		expect(parseArgs(["--work", "/w", "--host-add", "nonsense"]).success).toBe(false);
		expect(parseArgs(["--work", "/w", "--host-add", line, "--route", "relay"]).success).toBe(false);
		expect(parseArgs(["--work", "/w", "--platform", "android", "--route", "relay"]).success).toBe(false);
		expect(parseArgs(["--work", "/w", "--proxy-command", "nc"]).success).toBe(false);
	});

	test("takes the route, ssh when none is named", () => {
		expect(parseArgs(["--work", "/w"])).toMatchObject({ data: { route: "ssh" } });
		expect(parseArgs(["--work", "/w", "--route", "relay"])).toMatchObject({ data: { route: "relay" } });
		expect(parseArgs(["--work", "/w", "--route", "direct"])).toMatchObject({ data: { route: "direct" } });
		expect(parseArgs(["--work", "/w", "--platform", "android", "--route", "direct"]).success).toBe(false);
		expect(parseArgs(["--work", "/w", "--route", "carrier-pigeon"]).success).toBe(false);
	});

	test("reads the work dir, the builds to seed and the deadline", () => {
		expect(parseArgs(["--work", "/w", "--seed-builds", "/b", "--deadline-min", "30"])).toEqual({
			success: true,
			data: { workDir: "/w", seedBuilds: "/b", deadlineMin: 30, route: "ssh", platform: "ios" },
		});
	});

	test("refuses a missing work dir, a bad deadline and an unknown flag", () => {
		expect(parseArgs([]).success).toBe(false);
		expect(parseArgs(["--work", "/w", "--deadline-min", "soon"]).success).toBe(false);
		expect(parseArgs(["--work", "/w", "--nope"]).success).toBe(false);
	});
});

describe("parseJson", () => {
	test("the whole document, or nothing while it is still arriving", () => {
		expect(parseJson('{\n  "a": 1\n}\n')).toEqual({ a: 1 });
		expect(parseJson('{\n  "a":')).toBeUndefined();
		expect(parseJson("")).toBeUndefined();
	});
});
