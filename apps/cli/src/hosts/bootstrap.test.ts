import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { createHostCommand, type HostDeps } from "../commands/host";
import { expectContract } from "../contracts/contracts.testing";
import type { HostBootstrapJson } from "../contracts/host-bootstrap.schema";
import type { Fetch } from "../remote/api";
import { type TestContext, testContext } from "../testing";
import { checkHostCommand } from "./allowlist";
import { BOOTSTRAP_EXIT } from "./bootstrap";
import { readEnrollment, uplinkTokenPath } from "./enroll-store";
import { servicePaths } from "./service";
import { SERVICE_LABEL } from "./service-label";
import type { Connect, UplinkSocket } from "./uplink";
import { uplinkHost } from "./uplink-run";

const CODE = "wre_Q2xhdWRlRW5yb2xtZW50Q29kZQ";
const SECOND_CODE = "wre_c2Vjb25kRW5yb2xtZW50Q29kZQ";
const CREDENTIAL = "whc_c2VjcmV0SG9zdENyZWRlbnRpYWw";
const SECOND_CREDENTIAL = "whc_c2Vjb25kSG9zdENyZWRlbnRpYWw";
const API = "https://api.example.test";
const REPLY = {
	hostId: "host_1",
	credential: CREDENTIAL,
	organizationId: "org_1",
	relayUrl: "wss://relay.example.test",
};
const POLICY = JSON.stringify({ t: "policy", maxDevices: null, maxMemPct: null, maxCpuPct: null, exclusive: false });

type Answer = { status: number; body: unknown } | Error;
/** What the relay does with a credential: lets it in, closes with a code, or never answers. */
type RelayAnswer = "policy" | "silent" | number;

type Machine = {
	/** the only state kept between two runs: a home directory and launchd */
	ctx: TestContext;
	loaded: boolean;
	/** the agent's process ends at once, with this code */
	diesWith?: number;
	/** the loaded agent's process ended with this code and launchd left it so; loading it again starts a new one */
	ended?: number;
	/** `launchctl bootstrap` always fails like this */
	bootstrapFails?: string;
	exec: string[][];
	requests: Array<{ url: string; body: string }>;
	dials: string[];
	api: Answer[];
	relay: (credential: string) => RelayAnswer;
};

const machines: Machine[] = [];
afterEach(() => {
	for (const m of machines.splice(0)) m.ctx.cleanup();
});

function machine(o: Partial<Pick<Machine, "api" | "relay" | "diesWith" | "bootstrapFails">> = {}): Machine {
	const m: Machine = {
		ctx: testContext([]),
		loaded: false,
		exec: [],
		requests: [],
		dials: [],
		api: [{ status: 200, body: REPLY }],
		relay: () => "policy",
		...o,
	};
	m.ctx.env.HOME = m.ctx.env.WARDEN_HOME;
	m.ctx.env.WARDEN_API_URL = API;
	m.ctx.env.PATH = "/opt/homebrew/bin:/usr/bin";
	machines.push(m);
	return m;
}

const plistOf = (m: Machine) => servicePaths(m.ctx.env).plist;

function launchctl(m: Machine, argv: readonly string[]) {
	const ok = { exitCode: 0, stdout: "", stderr: "" };
	switch (argv[1]) {
		case "bootstrap":
			if (m.bootstrapFails !== undefined) return { ...ok, exitCode: 5, stderr: m.bootstrapFails };
			if (m.loaded) return { ...ok, exitCode: 5, stderr: "Bootstrap failed: 5: Input/output error" };
			m.loaded = true;
			m.ended = undefined;
			return ok;
		case "bootout":
			if (!m.loaded) return { ...ok, exitCode: 3, stderr: "No such process" };
			m.loaded = false;
			return ok;
		case "print":
			if (!m.loaded) return { ...ok, exitCode: 113 };
			if ((m.diesWith ?? m.ended) !== undefined) {
				return { ...ok, stdout: `\tstate = not running\n\tlast exit code = ${m.diesWith ?? m.ended}\n` };
			}
			return { ...ok, stdout: "\tstate = running\n\tpid = 77\n" };
		default:
			throw new Error(`unexpected launchctl ${argv.join(" ")}`);
	}
}

/** `plutil -extract EnvironmentVariables json -o - <plist>`, for the string dictionary warden writes. */
function plutil(path: string) {
	const xml = existsSync(path) ? readFileSync(path, "utf8") : "";
	const dict = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(xml)?.[1];
	if (dict === undefined) return { exitCode: 1, stdout: "", stderr: "no such key" };
	const pairs = [...dict.matchAll(/<key>(.*?)<\/key>\s*<string>(.*?)<\/string>/g)].map((p) => [p[1], p[2]]);
	return { exitCode: 0, stdout: JSON.stringify(Object.fromEntries(pairs)), stderr: "" };
}

function relay(m: Machine): Connect {
	return (_url, headers) => {
		const credential = headers.Authorization?.replace("Bearer ", "") ?? "";
		m.dials.push(credential);
		let handlers: Parameters<UplinkSocket["on"]>[0] | undefined;
		return {
			bufferedAmount: () => 0,
			send: () => {
				const answer = m.relay(credential);
				if (answer === "policy") handlers?.message(POLICY);
				else if (answer !== "silent") handlers?.close(answer);
			},
			close: (code) => handlers?.close(code),
			on: (h) => {
				handlers = h;
				queueMicrotask(() => h.open());
			},
		};
	};
}

type RunOptions = {
	stdin?: string | (() => Promise<string>);
	tty?: boolean;
	argv?: string[];
	env?: Record<string, string | undefined>;
	os?: NodeJS.Platform;
};

/** One `warden host …` on the machine, with its output kept apart from earlier runs. */
async function run(m: Machine, o: RunOptions = {}) {
	const fetch: Fetch = async (url, init) => {
		m.requests.push({ url, body: String(init?.body) });
		const answer = m.api.length > 1 ? m.api.shift() : m.api[0];
		if (answer === undefined || answer instanceof Error) throw answer ?? new Error("no answer");
		return new Response(JSON.stringify(answer.body), { status: answer.status });
	};
	const { stdin = CODE } = o;
	const deps: HostDeps = {
		enroll: { connect: relay(m), stdinTty: o.tty ?? false, uid: 501, self: ["/usr/local/bin/warden"] },
		bootstrap: { stdinTimeoutMs: 20, relayTimeoutMs: 20 },
	};
	m.ctx.stdout.length = 0;
	m.ctx.stderr.length = 0;
	const ctx: TestContext = {
		...m.ctx,
		argv: o.argv ?? ["bootstrap", "--json"],
		env: { ...m.ctx.env, ...o.env },
		os: o.os ?? "darwin",
		sleep: async () => {},
		readStdin: typeof stdin === "string" ? async () => stdin : stdin,
		fetch,
		exec: async (argv) => {
			m.exec.push([...argv]);
			if (argv[0] === "launchctl") return launchctl(m, argv);
			if (argv[0] === "plutil") return plutil(argv.at(-1) ?? "");
			return { exitCode: 1, stdout: "", stderr: "" };
		},
	};
	const exitCode = await createHostCommand(deps).run(ctx);
	return { exitCode, stdout: m.ctx.stdout.join("\n"), stderr: m.ctx.stderr.join("\n") };
}

/** The one document a run printed, checked against its published schema. */
function docOf(ran: { stdout: string }, fixture?: string): HostBootstrapJson {
	const doc: HostBootstrapJson = JSON.parse(ran.stdout);
	expectContract("warden.host.bootstrap", doc, fixture === undefined ? undefined : { name: fixture });
	return doc;
}

const agentEnv = (m: Machine): Record<string, string> => JSON.parse(plutil(plistOf(m)).stdout);

/** Every file under the machine's home, by path. */
function files(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true, recursive: true })
		.filter((e) => e.isFile())
		.map((e) => join(e.parentPath, e.name));
}

describe("warden host bootstrap", () => {
	test("a fresh machine: enrols with the piped code, proves the credential, starts the agent, prints one document", async () => {
		const m = machine();
		const ran = await run(m, { stdin: `${CODE}\n` });
		expect(ran.exitCode).toBe(0);
		expect(docOf(ran, "serving")).toEqual({
			schemaVersion: 1,
			status: "serving",
			alreadyEnrolled: false,
			hostId: "host_1",
			organizationId: "org_1",
			service: { label: SERVICE_LABEL, pid: 77, environment: agentEnv(m) },
		});
		expect(m.requests.map((r) => r.url)).toEqual([`${API}/v1/hosts/enroll`]);
		expect(JSON.parse(m.requests[0]?.body ?? "").token).toBe(CODE);
		expect(m.dials).toEqual([CREDENTIAL]);
		expect(statSync(uplinkTokenPath(m.ctx.env)).mode & 0o777).toBe(0o600);
		expect(readEnrollment(m.ctx)?.hostId).toBe("host_1");
	});

	test("the code is in no file, no output and no argv; the credential only in its own file", async () => {
		const m = machine();
		const ran = await run(m);
		const seen = [ran.stdout, ran.stderr, ...m.exec.flat()].join("\n");
		expect(seen).not.toContain("wre_");
		expect(seen).not.toContain("whc_");
		const home = m.ctx.env.WARDEN_HOME ?? "";
		const holding = (secret: string) => files(home).filter((f) => readFileSync(f).includes(secret));
		expect(holding(CODE)).toEqual([]);
		expect(holding(CREDENTIAL)).toEqual([uplinkTokenPath(m.ctx.env)]);
	});

	test("the credential is proven before the agent starts: a second uplink would end the agent's for good", async () => {
		const m = machine();
		m.relay = () => {
			expect(m.loaded).toBe(false);
			return "policy";
		};
		expect((await run(m)).exitCode).toBe(0);
		expect(m.dials).toHaveLength(1);
	});

	test("WARDEN_EPHEMERAL reaches the long-lived runner, and the document shows it", async () => {
		const off = machine();
		const doc = docOf(await run(off, { env: { WARDEN_EPHEMERAL: "0" } }));
		expect(agentEnv(off).WARDEN_EPHEMERAL).toBe("0");
		expect(doc.status === "serving" && doc.service.environment.WARDEN_EPHEMERAL).toBe("0");

		const unset = machine();
		const plain = docOf(await run(unset));
		expect(agentEnv(unset)).not.toHaveProperty("WARDEN_EPHEMERAL");
		expect(plain.status === "serving" && plain.service.environment).not.toHaveProperty("WARDEN_EPHEMERAL");
	});

	test("run again while the runner serves: nothing is touched, no code is spent, stdin is drained", async () => {
		const m = machine();
		await run(m, { env: { WARDEN_EPHEMERAL: "0" } });
		let drained = false;
		const again = await run(m, {
			stdin: async () => {
				drained = true;
				return SECOND_CODE;
			},
		});
		expect(again.exitCode).toBe(0);
		// the environment is the running agent's, not this command's
		expect(docOf(again, "already-serving")).toMatchObject({
			status: "serving",
			alreadyEnrolled: true,
			hostId: "host_1",
			service: { pid: 77, environment: { WARDEN_EPHEMERAL: "0" } },
		});
		expect(drained).toBe(true);
		expect(m.requests).toHaveLength(1);
		expect(m.dials).toHaveLength(1);
		expect(m.exec.filter((a) => a[1] === "bootout")).toEqual([]);
	});

	test("after host unenroll (a saved disk): a new code makes a new enrolment and the old credential is gone", async () => {
		const m = machine({
			api: [
				{ status: 200, body: REPLY },
				{ status: 200, body: { ...REPLY, credential: SECOND_CREDENTIAL } },
			],
		});
		await run(m);
		const unenrolled = await run(m, { argv: ["unenroll", "--json"], stdin: "" });
		expect(unenrolled.exitCode).toBe(0);
		expect(m.loaded).toBe(false);
		expect(existsSync(plistOf(m))).toBe(false);

		m.relay = (credential) => (credential === SECOND_CREDENTIAL ? "policy" : 4403);
		const ran = await run(m, { stdin: SECOND_CODE });
		expect(ran.exitCode).toBe(0);
		expect(docOf(ran)).toMatchObject({ status: "serving", alreadyEnrolled: false });
		expect(JSON.parse(m.requests[1]?.body ?? "").token).toBe(SECOND_CODE);
		expect(m.dials).toEqual([CREDENTIAL, SECOND_CREDENTIAL]);
		expect(readFileSync(uplinkTokenPath(m.ctx.env), "utf8").trim()).toBe(SECOND_CREDENTIAL);
		expect(m.loaded).toBe(true);
	});

	test("host unenroll exits 0 on a machine that never enrolled", async () => {
		const ran = await run(machine(), { argv: ["unenroll", "--json"], stdin: "" });
		expect(ran.exitCode).toBe(0);
		expect(JSON.parse(ran.stdout)).toEqual({ unenrolled: false });
	});

	describe("enrolled, but not serving", () => {
		/** Enrolled with a credential the relay did not answer about, so nothing was started. */
		async function stranded(): Promise<Machine> {
			const m = machine({ relay: () => "silent" });
			expect((await run(m)).exitCode).toBe(BOOTSTRAP_EXIT["relay-unavailable"]);
			return m;
		}

		test("a good credential is kept: the agent starts and the new code stays unspent", async () => {
			const m = await stranded();
			m.relay = () => "policy";
			const ran = await run(m, { stdin: SECOND_CODE });
			expect(ran.exitCode).toBe(0);
			expect(docOf(ran)).toMatchObject({ status: "serving", alreadyEnrolled: true });
			expect(m.requests).toHaveLength(1);
			expect(m.loaded).toBe(true);
		});

		test("a refused credential is replaced with the new code, in the same run", async () => {
			const m = await stranded();
			m.api = [{ status: 200, body: { ...REPLY, credential: SECOND_CREDENTIAL } }];
			m.relay = (credential) => (credential === CREDENTIAL ? 4401 : "policy");
			const ran = await run(m, { stdin: SECOND_CODE });
			expect(ran.exitCode).toBe(0);
			expect(docOf(ran)).toMatchObject({ status: "serving", alreadyEnrolled: false });
			expect(readFileSync(uplinkTokenPath(m.ctx.env), "utf8").trim()).toBe(SECOND_CREDENTIAL);
		});

		test("a lost credential file is not an enrolment", async () => {
			const m = await stranded();
			rmSync(uplinkTokenPath(m.ctx.env));
			m.relay = () => "policy";
			expect(docOf(await run(m, { stdin: SECOND_CODE }))).toMatchObject({ status: "serving", alreadyEnrolled: false });
			expect(m.requests).toHaveLength(2);
		});
	});

	describe("an agent left on a saved disk, its credential no longer good", () => {
		/** The agent's own command (`host uplink`) against a relay that closes every uplink with `code`. */
		async function refusedAgent(code: number) {
			let dials = 0;
			const closing = Bun.serve({
				port: 0,
				fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response(null, { status: 400 })),
				websocket: {
					open: (ws) => {
						dials++;
						ws.close(code, "");
					},
					message: () => {},
				},
			});
			const m = machine({
				api: [
					{ status: 200, body: { ...REPLY, relayUrl: `ws://127.0.0.1:${closing.port}` } },
					{ status: 200, body: { ...REPLY, credential: SECOND_CREDENTIAL } },
				],
			});
			expect((await run(m)).exitCode).toBe(0);
			try {
				const exitCode = await uplinkHost(m.ctx, { tokenFile: uplinkTokenPath(m.ctx.env) });
				// launchd keeps the job loaded and does not start it again
				m.ended = exitCode;
				return { m, exitCode, dials };
			} finally {
				await closing.stop(true);
			}
		}

		for (const code of [4401, 4403]) {
			test(`${code}: it dials once and exits 0, which launchd does not restart; the next bootstrap takes the new code`, async () => {
				const { m, exitCode, dials } = await refusedAgent(code);
				expect({ exitCode, dials }).toEqual({ exitCode: 0, dials: 1 });
				expect(readFileSync(plistOf(m), "utf8")).toMatch(/<key>SuccessfulExit<\/key>\s*<false\/>/);

				m.relay = (credential) => (credential === CREDENTIAL ? code : "policy");
				const ran = await run(m, { stdin: SECOND_CODE });
				expect(ran.exitCode).toBe(0);
				expect(docOf(ran)).toMatchObject({ status: "serving", alreadyEnrolled: false });
				expect(readFileSync(uplinkTokenPath(m.ctx.env), "utf8").trim()).toBe(SECOND_CREDENTIAL);
			});
		}

		test("host unenroll removes it all, and a bootstrap after that starts fresh", async () => {
			const { m } = await refusedAgent(4403);
			const unenrolled = await run(m, { argv: ["unenroll", "--json"], stdin: "" });
			expect(unenrolled.exitCode).toBe(0);
			expect([m.loaded, existsSync(plistOf(m)), existsSync(uplinkTokenPath(m.ctx.env))]).toEqual([false, false, false]);
			expect(readEnrollment(m.ctx)).toBeUndefined();

			const ran = await run(m, { stdin: SECOND_CODE });
			expect(docOf(ran)).toMatchObject({ status: "serving", alreadyEnrolled: false });
			expect(readFileSync(uplinkTokenPath(m.ctx.env), "utf8").trim()).toBe(SECOND_CREDENTIAL);
		});
	});

	describe("each failure has its own status and exit code", () => {
		const unsent = Object.assign(new Error("Unable to connect"), { code: "ConnectionRefused" });
		const refused = { status: 401, body: { error: `code ${CODE} is used`, code: "ENROLLMENT_INVALID" } };
		const cases: Array<{
			name: string;
			status: keyof typeof BOOTSTRAP_EXIT;
			machine: Parameters<typeof machine>[0];
			run?: RunOptions;
			enrolled: boolean;
		}> = [
			{ name: "a used code", status: "code-refused", machine: { api: [refused] }, enrolled: false },
			{ name: "no code", status: "code-refused", machine: {}, run: { stdin: " \n" }, enrolled: false },
			{ name: "not a code", status: "code-refused", machine: {}, run: { stdin: "whc_abcdefghijk" }, enrolled: false },
			{ name: "an API that is down", status: "api-unavailable", machine: { api: [unsent] }, enrolled: false },
			{
				name: "an API error",
				status: "api-unavailable",
				machine: { api: [{ status: 503, body: {} }] },
				enrolled: false,
			},
			{
				name: "a rate limit",
				status: "api-unavailable",
				machine: { api: [{ status: 429, body: {} }] },
				enrolled: false,
			},
			{
				name: "a bad reply",
				status: "api-unavailable",
				machine: { api: [{ status: 200, body: {} }] },
				enrolled: false,
			},
			{ name: "a silent relay", status: "relay-unavailable", machine: { relay: () => "silent" }, enrolled: true },
			{ name: "a restarting relay", status: "relay-unavailable", machine: { relay: () => 1012 }, enrolled: true },
			{ name: "a refused credential", status: "relay-refused", machine: { relay: () => 4401 }, enrolled: false },
			{ name: "an agent that dies", status: "service-failed", machine: { diesWith: 1 }, enrolled: true },
			{
				name: "no GUI session",
				status: "service-failed",
				machine: { bootstrapFails: "Domain does not support specified action" },
				enrolled: true,
			},
			{ name: "no API", status: "failed", machine: {}, run: { env: { WARDEN_API_URL: undefined } }, enrolled: false },
			{ name: "a terminal", status: "failed", machine: {}, run: { tty: true }, enrolled: false },
			{ name: "another system", status: "failed", machine: {}, run: { os: "linux" }, enrolled: false },
		];
		for (const c of cases) {
			test(`${c.name}: ${c.status}`, async () => {
				const m = machine(c.machine);
				const ran = await run(m, c.run);
				expect(ran.exitCode).toBe(BOOTSTRAP_EXIT[c.status]);
				const doc = docOf(ran, c.status);
				expect(doc.status).toBe(c.status);
				expect(readEnrollment(m.ctx) !== undefined).toBe(c.enrolled);
				// the last thing on stderr is the reason, short enough for whoever shows only the end of it
				const reason = ran.stderr.split("\n").at(-1) ?? "";
				expect(reason).toBe(`warden host bootstrap: ${"message" in doc ? doc.message : ""}`);
				expect(reason.length).toBeLessThan(300);
				expect(ran.stdout + ran.stderr).not.toMatch(/wre_|whc_/);
			});
		}

		test("the exit codes are distinct, and 0 is only for a runner that serves", () => {
			const codes = Object.values(BOOTSTRAP_EXIT);
			expect(new Set(codes).size).toBe(codes.length);
			expect(codes).not.toContain(0);
		});

		test("a stdin nobody closes ends the run instead of holding it", async () => {
			const ran = await run(machine(), { stdin: () => new Promise(() => {}) });
			expect(ran.exitCode).toBe(BOOTSTRAP_EXIT["code-refused"]);
		});

		test("an agent that cannot be replaced gives up inside a caller's two minutes", async () => {
			const m = machine();
			m.loaded = true;
			m.bootstrapFails = "Bootstrap failed: 37: Operation already in progress";
			expect((await run(m)).exitCode).toBe(BOOTSTRAP_EXIT["service-failed"]);
			expect(m.exec.filter((a) => a[1] === "bootstrap").length).toBeLessThan(200);
		});
	});

	test("a laptop cannot run it over the relay", () => {
		expect(checkHostCommand("warden host bootstrap --json", { ttlMaxMs: 60_000 }).success).toBe(false);
	});
});
