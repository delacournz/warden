import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHostCommand, type HostDeps } from "../commands/host";
import type { Fetch } from "../remote/api";
import { credentialsPath, DEFAULT_API_URL, writeAccount } from "../remote/credentials";
import { fakeExec, scriptedUi, type TestContext, testContext } from "../testing";
import { currentBuild } from "../update/build-info";
import { checkHostCommand } from "./allowlist";
import { ENROLLMENT_META, readEnrollment, uplinkTokenPath } from "./enroll-store";
import { servicePaths } from "./service";
import { systemdPaths } from "./service-systemd";
import type { Connect, UplinkSocket } from "./uplink";

const CODE = "wre_Q2xhdWRlRW5yb2xtZW50Q29kZQ";
const CREDENTIAL = "whc_c2VjcmV0SG9zdENyZWRlbnRpYWw";
const API = "https://api.example.test";
const STILL_LISTED =
	"this Mac only: the runner stays listed in the web app until an org owner or admin removes it there";

const ctxs: TestContext[] = [];
afterEach(() => {
	for (const ctx of ctxs.splice(0)) ctx.cleanup();
});

type Call = { url: string; init: RequestInit | undefined };

function fakeApi(status: number, body: unknown, calls: Call[] = []): Fetch {
	return async (url, init) => {
		calls.push({ url, init });
		return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
	};
}

const REPLY = {
	hostId: "host_1",
	credential: CREDENTIAL,
	organizationId: "org_1",
	relayUrl: "wss://relay.example.test",
};

function context(
	argv: string[],
	o: { fetch?: Fetch; stdin?: string; interactive?: boolean; exec?: ReturnType<typeof fakeExec> } = {}
): TestContext {
	const ctx = testContext(argv, {
		fetch: o.fetch ?? fakeApi(200, REPLY),
		readStdin: async () => o.stdin ?? "",
		ui: scriptedUi({ interactive: o.interactive ?? false }),
		exec: o.exec ?? fakeExec([["launchctl", {}]]),
		os: "darwin",
		sleep: async () => {},
	});
	ctxs.push(ctx);
	return ctx;
}

const POLICY = JSON.stringify({ t: "policy", maxDevices: null, maxMemPct: null, maxCpuPct: null, exclusive: false });

/** A relay that answers the credential check's `hello` with `policy` (accepts it), or closes with `code`. */
function relayAnswering(answer: "policy" | number, log: string[] = []): Connect {
	return (url, headers) => {
		log.push(`dial ${url} ${headers.Authorization}`);
		let handlers: Parameters<UplinkSocket["on"]>[0] | undefined;
		return {
			bufferedAmount: () => 0,
			send: () => {
				if (answer === "policy") handlers?.message(POLICY);
				else handlers?.close(answer);
			},
			close: (code) => {
				log.push(`close ${code}`);
				handlers?.close(code);
			},
			on: (h) => {
				handlers = h;
				queueMicrotask(() => h.open());
			},
		};
	};
}

function deps(
	secret?: string,
	prompts: string[] = [],
	stdinTty = false,
	connect: Connect = relayAnswering("policy")
): HostDeps {
	return {
		enroll: {
			connect,
			stdinTty,
			uid: 501,
			self: ["/usr/local/bin/warden"],
			readSecret: async (message) => {
				prompts.push(message);
				return secret;
			},
		},
	};
}

const run = (ctx: TestContext, d: HostDeps = deps()) => createHostCommand(d).run(ctx);

/** Every byte the command printed, everywhere. */
const printed = (ctx: TestContext) => [...ctx.stdout, ...ctx.stderr].join("\n");

describe("warden host enroll", () => {
	test("happy path from piped stdin: calls the API, writes a 0600 credential, pins, starts the service", async () => {
		const calls: Call[] = [];
		const launchctl: string[][] = [];
		const ctx = context(["enroll", "--api", API, "--json"], {
			fetch: fakeApi(200, REPLY, calls),
			stdin: `${CODE}\n`,
			exec: fakeExec(
				[
					["launchctl print", { stdout: "\tstate = running\n\tpid = 77\n" }],
					["launchctl", {}],
				],
				launchctl
			),
		});
		expect(await run(ctx)).toBe(0);

		expect(calls).toHaveLength(1);
		expect(calls[0]?.url).toBe(`${API}/v1/hosts/enroll`);
		expect(calls[0]?.init?.method).toBe("POST");
		const body = JSON.parse(String(calls[0]?.init?.body));
		expect(body).toEqual({
			token: CODE,
			version: currentBuild().version,
			os: "darwin",
			arch: process.arch,
			hardware: { totalMemMb: expect.any(Number), perfCores: expect.any(Number), effCores: expect.any(Number) },
		});

		const tokenFile = uplinkTokenPath(ctx.env);
		expect(readFileSync(tokenFile, "utf8").trim()).toBe(CREDENTIAL);
		expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
		expect(readEnrollment(ctx)).toEqual({
			hostId: "host_1",
			organizationId: "org_1",
			apiUrl: API,
			relayUrl: "wss://relay.example.test",
			tokenFile,
		});
		expect(existsSync(servicePaths(ctx.env).plist)).toBe(true);
		expect(launchctl.some((c) => c[1] === "bootstrap")).toBe(true);

		const doc = JSON.parse(ctx.stdout.join(""));
		expect(doc).toEqual({
			hostId: "host_1",
			organizationId: "org_1",
			apiUrl: API,
			relayUrl: "wss://relay.example.test",
			tokenFile,
			verified: true,
			service: { kind: "running", pid: 77 },
			network: "any",
			tailscale: null,
		});
		expect(launchctl.some((c) => c.join(" ").includes("tailscale"))).toBe(false);
		expect(printed(ctx)).not.toContain(CODE);
		expect(printed(ctx)).not.toContain(CREDENTIAL);
		expect(ctx.db.getMeta(ENROLLMENT_META)).not.toContain(CREDENTIAL);
	});

	test("hidden prompt on a TTY; --no-service writes no plist and runs no launchctl", async () => {
		const prompts: string[] = [];
		const launchctl: string[][] = [];
		const ctx = context(["enroll", "--api", API, "--no-service"], {
			interactive: true,
			exec: fakeExec([], launchctl),
		});
		expect(await run(ctx, deps(CODE, prompts, true))).toBe(0);
		expect(prompts).toHaveLength(1);
		expect(existsSync(servicePaths(ctx.env).plist)).toBe(false);
		expect(launchctl.filter((c) => c[0] === "launchctl")).toEqual([]);
		expect(printed(ctx)).toContain("host_1");
		expect(printed(ctx)).toContain("warden host uplink");
		expect(printed(ctx)).not.toContain(CODE);
		expect(printed(ctx)).not.toContain(CREDENTIAL);
	});

	test("stderr redirected on a terminal: still the hidden prompt, never an echoing stdin read", async () => {
		const prompts: string[] = [];
		const ctx = context(["enroll", "--api", API, "--no-service"], { interactive: false });
		let stdinReads = 0;
		ctx.readStdin = async () => {
			stdinReads++;
			return CODE;
		};
		expect(await run(ctx, deps(CODE, prompts, true))).toBe(0);
		expect(prompts).toHaveLength(1);
		expect(stdinReads).toBe(0);
		expect(printed(ctx)).not.toContain(CODE);
	});

	test("--token-file reads the code from a file", async () => {
		const ctx = context(["enroll", "--api", API, "--no-service"]);
		const file = join(ctx.env.WARDEN_HOME ?? "", "code.txt");
		writeFileSync(file, `  ${CODE}  \n`);
		ctx.argv.push("--token-file", file);
		const calls: Call[] = [];
		ctx.fetch = fakeApi(200, REPLY, calls);
		expect(await run(ctx)).toBe(0);
		expect(JSON.parse(String(calls[0]?.init?.body)).token).toBe(CODE);
	});

	test("a code passed as an argument is refused, never sent and never echoed", async () => {
		const calls: Call[] = [];
		const ctx = context(["enroll", CODE, "--api", API, "--json"], { fetch: fakeApi(200, REPLY, calls) });
		expect(await run(ctx)).toBe(1);
		expect(calls).toHaveLength(0);
		expect(printed(ctx)).toContain("never as an argument");
		expect(printed(ctx)).toContain("shell history");
		expect(printed(ctx)).not.toContain(CODE);
		expect(readEnrollment(ctx)).toBeUndefined();
	});

	test("--name is not an option: the admin names the runner in the web app", async () => {
		const calls: Call[] = [];
		const ctx = context(["enroll", "--api", API, "--name", "mini", "--no-service"], {
			stdin: CODE,
			fetch: fakeApi(200, REPLY, calls),
		});
		expect(await run(ctx)).toBe(1);
		expect(calls).toHaveLength(0);
		expect(printed(ctx)).toContain("unknown option '--name'");
	});

	test("something that is not an enrollment code is refused before any request", async () => {
		const calls: Call[] = [];
		const ctx = context(["enroll", "--api", API], { stdin: "whc_oops\n", fetch: fakeApi(200, REPLY, calls) });
		expect(await run(ctx)).toBe(1);
		expect(calls).toHaveLength(0);
		expect(printed(ctx)).toContain("wre_");
		expect(printed(ctx)).not.toContain("whc_oops");
	});

	test("no code at all (empty stdin) says how to give one", async () => {
		const ctx = context(["enroll", "--api", API]);
		expect(await run(ctx)).toBe(1);
		expect(printed(ctx)).toContain("--token-file");
	});

	test.each([
		["http://relay.example.test", "wss://"],
		["wss://relay.example.test/v1/hosts", "no path"],
		["wss://u:p@relay.example.test", "no user info"],
		["ws://relay.example.test", "ws:// only for localhost"],
	])("refuses relayUrl %s: nothing written", async (relayUrl, why) => {
		const ctx = context(["enroll", "--api", API, "--no-service"], {
			stdin: CODE,
			fetch: fakeApi(200, { ...REPLY, relayUrl }),
		});
		expect(await run(ctx)).toBe(1);
		expect(printed(ctx)).toContain(why);
		expect(existsSync(uplinkTokenPath(ctx.env))).toBe(false);
		expect(readEnrollment(ctx)).toBeUndefined();
		expect(printed(ctx)).not.toContain(CREDENTIAL);
	});

	test("a reply without a whc_ credential is refused", async () => {
		const ctx = context(["enroll", "--api", API, "--no-service"], {
			stdin: CODE,
			fetch: fakeApi(200, { ...REPLY, credential: "nope" }),
		});
		expect(await run(ctx)).toBe(1);
		expect(printed(ctx)).toContain("unexpected reply");
		expect(existsSync(uplinkTokenPath(ctx.env))).toBe(false);
	});

	test.each([401, 404, 410])("a used or expired code (HTTP %d) gives a clear message", async (status) => {
		const ctx = context(["enroll", "--api", API, "--json"], {
			stdin: CODE,
			fetch: fakeApi(status, { message: `token ${CODE} already used` }),
		});
		expect(await run(ctx)).toBe(1);
		const all = printed(ctx);
		expect(all).toContain(`HTTP ${status}`);
		expect(all).toContain("single-use");
		expect(all).toContain("new one");
		expect(all).not.toContain(CODE);
		expect(readEnrollment(ctx)).toBeUndefined();
	});

	test.each([
		{ billingUrl: "https://app.test/billing", link: true },
		{ billingUrl: "javascript:alert(1)", link: false },
		{ billingUrl: undefined, link: false },
	])(
		"no paid plan (HTTP 402, billing page $billingUrl): the code still works on a paid plan, and a Tailscale only runner needs none",
		async (o) => {
			const ctx = context(["enroll", "--api", API], {
				stdin: CODE,
				fetch: fakeApi(402, {
					success: false,
					error: "Warden's relay needs a Pro or Team plan. Without one, self-hosted runners work over Tailscale only",
					code: "PLAN_REQUIRED",
					billingUrl: o.billingUrl,
				}),
			});
			expect(await run(ctx)).toBe(1);
			const all = printed(ctx);
			expect(all).toContain(
				"HTTP 402: Warden's relay needs a Pro or Team plan. Without one, self-hosted runners work over Tailscale only"
			);
			expect(all).toContain("The code was not used");
			expect(all).not.toContain("single-use");
			expect(all).toContain("make a new code for a Tailscale only runner");
			expect(all).not.toContain("new one");
			expect(all).not.toContain(CODE);
			expect(all.includes(`at ${o.billingUrl}`)).toBe(o.link);
			expect(readEnrollment(ctx)).toBeUndefined();
		}
	);

	test.each([
		"Without a Pro or Team plan, an organization may have at most 3 self-hosted runners. Remove one, or upgrade",
		"A host with this name already exists in this organization",
	])(
		"the code is fine but the organization can't take the runner (HTTP 409: %s): the same code works afterwards",
		async (error) => {
			const ctx = context(["enroll", "--api", API], { stdin: CODE, fetch: fakeApi(409, { success: false, error }) });
			expect(await run(ctx)).toBe(1);
			const all = printed(ctx);
			expect(all).toContain(`HTTP 409: ${error}`);
			expect(all).toContain("The code was not used");
			expect(all).not.toContain("ask an org owner or admin for a new one");
			expect(all).not.toContain(CODE);
			expect(readEnrollment(ctx)).toBeUndefined();
		}
	);

	test("a runner limit that a plan would raise (HTTP 409) links to the billing page", async () => {
		const body = { success: false, error: "at most 3", code: "HOST_LIMIT", billingUrl: "https://app.test/billing" };
		const ctx = context(["enroll", "--api", API], { stdin: CODE, fetch: fakeApi(409, body) });
		expect(await run(ctx)).toBe(1);
		expect(printed(ctx)).toContain("(plans: https://app.test/billing)");
	});

	test("a refusal carries the API's own reason, names the API asked and says how to ask another", async () => {
		const ctx = context(["enroll", "--api", API], {
			stdin: CODE,
			fetch: fakeApi(401, {
				success: false,
				error: "This enrolment code is invalid, already used or expired",
				code: "ENROLLMENT_INVALID",
			}),
		});
		expect(await run(ctx)).toBe(1);
		const all = printed(ctx);
		expect(all).toContain(`warden-api at ${API} refused the enrollment code`);
		expect(all).toContain("HTTP 401: This enrolment code is invalid, already used or expired");
		expect(all).toContain("only on the warden that made it");
		expect(all).toContain("--api <url>");
		expect(all).not.toContain(CODE);
	});

	test("the server route not built yet (HTTP 501) says so", async () => {
		const ctx = context(["enroll", "--api", API], { stdin: CODE, fetch: fakeApi(501, { error: "not implemented" }) });
		expect(await run(ctx)).toBe(1);
		expect(printed(ctx)).toContain("does not support host enrollment yet");
	});

	test("a network failure never echoes the code", async () => {
		const ctx = context(["enroll", "--api", API], {
			stdin: CODE,
			fetch: async () => {
				throw new Error(`connect failed while sending ${CODE}`);
			},
		});
		expect(await run(ctx)).toBe(1);
		expect(printed(ctx)).toContain("cannot reach warden-api");
		expect(printed(ctx)).not.toContain(CODE);
	});

	/** A reply whose body breaks off while it is read. */
	const cutOff = (status: number) =>
		new Response(new ReadableStream({ start: (c) => c.error(new Error(`socket closed ${CODE}`)) }), { status });

	test.each([
		["not JSON", () => new Response(`<html>${CODE}`)],
		["empty", () => new Response("")],
		["cut off", () => cutOff(200)],
	])("an accepted enrollment whose reply is %s: the code is spent, and it is never sent again", async (_, reply) => {
		const calls: Call[] = [];
		const ctx = context(["enroll", "--api", API], {
			stdin: CODE,
			fetch: async (url, init) => {
				calls.push({ url, init });
				return reply();
			},
		});
		expect(await run(ctx)).toBe(1);
		expect(calls).toHaveLength(1);
		const all = printed(ctx);
		expect(all).toContain("warden-api sent an unexpected reply to the enrollment (not JSON). The code is spent: ");
		expect(all).not.toContain("cannot reach");
		expect(all).not.toContain(CODE);
	});

	test.each([
		["not JSON", () => new Response(`<html>${CODE}`, { status: 502 })],
		["empty", () => new Response("", { status: 502 })],
		["cut off", () => cutOff(502)],
	])("a failure whose body is %s says the status and quotes nothing", async (_, reply) => {
		const ctx = context(["enroll", "--api", API], { stdin: CODE, fetch: async () => reply() });
		expect(await run(ctx)).toBe(1);
		expect(printed(ctx)).toContain("warden-api failed (HTTP 502): try again shortly");
		expect(printed(ctx)).not.toContain(CODE);
	});

	test("the request carries no session and asks for JSON", async () => {
		const calls: Call[] = [];
		const ctx = context(["enroll", "--api", `${API}/`, "--no-service"], {
			stdin: CODE,
			fetch: fakeApi(200, REPLY, calls),
		});
		expect(await run(ctx)).toBe(0);
		expect(calls.map((c) => c.url)).toEqual([`${API}/v1/hosts/enroll`]);
		expect(Object.fromEntries(new Headers(calls[0]?.init?.headers).entries())).toEqual({
			accept: "application/json",
			"content-type": "application/json",
		});
	});

	test("the request is given up after 30 s", async () => {
		const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort());
		try {
			const calls: Call[] = [];
			const ctx = context(["enroll", "--api", API, "--no-service"], {
				stdin: CODE,
				fetch: fakeApi(200, REPLY, calls),
			});
			await run(ctx);
			expect(timeout).toHaveBeenCalledWith(30_000);
			expect(calls[0]?.init?.signal?.aborted).toBe(true);
		} finally {
			timeout.mockRestore();
		}
	});

	test("plain http to a non-local API is refused (the code would travel in clear)", async () => {
		const calls: Call[] = [];
		const ctx = context(["enroll", "--api", "http://api.example.test"], {
			stdin: CODE,
			fetch: fakeApi(200, REPLY, calls),
		});
		expect(await run(ctx)).toBe(1);
		expect(calls).toHaveLength(0);
		expect(printed(ctx)).toContain("https://");
	});

	test("already enrolled: refused until unenroll", async () => {
		const ctx = context(["enroll", "--api", API, "--no-service"], { stdin: CODE });
		expect(await run(ctx)).toBe(0);
		const again = testContext(["enroll", "--api", API, "--no-service"], {
			store: ctx.store,
			env: ctx.env,
			fetch: fakeApi(200, REPLY),
			readStdin: async () => CODE,
			os: "darwin",
		});
		ctxs.push(again);
		expect(await run(again)).toBe(1);
		expect(printed(again)).toContain("warden host unenroll");
	});

	test("no background service here: refused before the one-time code is read or spent", async () => {
		for (const os of ["linux", "win32"] as const) {
			const calls: Call[] = [];
			const ctx = context(["enroll", "--api", API], { stdin: CODE, fetch: fakeApi(200, REPLY, calls) });
			ctx.os = os;
			ctx.readStdin = async () => {
				throw new Error("the code was read");
			};
			expect(await run(ctx)).toBe(1);
			expect(calls).toHaveLength(0);
			expect(printed(ctx)).toContain("--no-service");
		}
	});
});

describe("on Linux and WSL2 the service is a systemd user unit", () => {
	const SHOWN = "LoadState=loaded\nActiveState=active\nMainPID=88\nExecMainStatus=0\n";

	function linux(argv: string[], o: { linger?: boolean; wsl?: boolean } = {}, calls: string[][] = []): TestContext {
		const ctx = context(argv, {
			stdin: CODE,
			exec: fakeExec(
				[
					["systemctl --user show nz", { stdout: SHOWN }],
					["systemctl", {}],
					["loginctl show-user", { stdout: "no\n" }],
					["loginctl", { exitCode: o.linger === false ? 1 : 0 }],
				],
				calls
			),
		});
		ctx.os = "linux";
		ctx.env.USER = "ci";
		if (o.wsl) ctx.env.WSL_DISTRO_NAME = "Ubuntu";
		return ctx;
	}

	test("enroll writes and starts it, then status, stop and unenroll act on it; launchctl never runs", async () => {
		const calls: string[][] = [];
		const ctx = linux(["enroll", "--api", API, "--json"], {}, calls);
		expect(await run(ctx)).toBe(0);
		expect(JSON.parse(ctx.stdout.join("")).service).toEqual({ kind: "running", pid: 88 });
		const { unit } = systemdPaths(ctx.env);
		expect(readFileSync(unit, "utf8")).toContain('ExecStart="/usr/local/bin/warden" "host" "uplink"');
		expect(printed(ctx)).not.toContain("enable-linger");

		const again = (argv: string[]) => {
			ctx.argv = argv;
			ctx.stdout.length = 0;
			return run(ctx);
		};
		expect(await again(["service", "status", "--json"])).toBe(0);
		expect(JSON.parse(ctx.stdout.join(""))).toEqual({ unit, state: { kind: "running", pid: 88 } });
		expect(await again(["service", "stop"])).toBe(0);
		expect(await again(["unenroll"])).toBe(0);
		expect(ctx.stdout.join("")).toContain("this machine only");
		expect(existsSync(unit)).toBe(false);
		expect(calls.filter((c) => c[0] === "launchctl")).toEqual([]);
	});

	test("lingering refused: still enrolled, with the command an administrator runs", async () => {
		const ctx = linux(["enroll", "--api", API], { linger: false });
		expect(await run(ctx)).toBe(0);
		expect(printed(ctx)).toContain("sudo loginctl enable-linger ci");
		expect(printed(ctx)).not.toContain("Windows");
	});

	test("in WSL2 it says Windows stops the distro, and where the fix is", async () => {
		const ctx = linux(["enroll", "--api", API], { wsl: true });
		expect(await run(ctx)).toBe(0);
		expect(printed(ctx)).toContain("hosts#a-windows-machine");
	});
});

describe("the swapped credential is checked with the relay before enrollment succeeds", () => {
	test("accepted: dialled with the new credential, never the code, and closed before the service starts", async () => {
		const log: string[] = [];
		const exec = fakeExec([
			["launchctl print", { stdout: "\tstate = running\n\tpid = 77\n" }],
			["launchctl", {}],
		]);
		const ctx = context(["enroll", "--api", API], {
			stdin: CODE,
			exec: (argv, opts) => {
				if (argv[1] === "bootstrap") log.push("bootstrap");
				return exec(argv, opts);
			},
		});
		expect(await run(ctx, deps(undefined, [], false, relayAnswering("policy", log)))).toBe(0);
		expect(log).toEqual([
			`dial wss://relay.example.test/v1/hosts/uplink Bearer ${CREDENTIAL}`,
			"close 1000",
			"bootstrap",
		]);
		expect(printed(ctx)).toContain("the relay accepted this runner's credential");
		expect(printed(ctx)).not.toContain(CREDENTIAL);
	});

	test.each([4401, 4403])(
		"refused (%d): fails, keeps nothing, starts no service, says how to recover",
		async (code) => {
			const launchctl: string[][] = [];
			const ctx = context(["enroll", "--api", API, "--json"], {
				stdin: CODE,
				exec: fakeExec([["launchctl", {}]], launchctl),
			});
			expect(await run(ctx, deps(undefined, [], false, relayAnswering(code)))).toBe(1);
			expect(existsSync(uplinkTokenPath(ctx.env))).toBe(false);
			expect(readEnrollment(ctx)).toBeUndefined();
			expect(existsSync(servicePaths(ctx.env).plist)).toBe(false);
			expect(launchctl.filter((c) => c[0] === "launchctl")).toEqual([]);
			const all = printed(ctx);
			expect(all).toContain(`(${code})`);
			expect(all).toContain("remove this runner in the web app");
			expect(all).not.toContain(CREDENTIAL);
			expect(all).not.toContain(CODE);
		}
	);

	test.each([1006, 1012])(
		"no answer (%d): the credential is kept, the service starts, verified is false",
		async (code) => {
			const ctx = context(["enroll", "--api", API, "--json"], { stdin: CODE });
			expect(await run(ctx, deps(undefined, [], false, relayAnswering(code)))).toBe(0);
			expect(readFileSync(uplinkTokenPath(ctx.env), "utf8").trim()).toBe(CREDENTIAL);
			expect(existsSync(servicePaths(ctx.env).plist)).toBe(true);
			expect(JSON.parse(ctx.stdout.join(""))).toMatchObject({ hostId: "host_1", verified: false });
			expect(ctx.stderr.join("\n")).toContain("could not confirm");
			expect(printed(ctx)).not.toContain(CREDENTIAL);
		}
	);

	test("a reply that hands the code back as the credential is refused before any dial", async () => {
		const log: string[] = [];
		const ctx = context(["enroll", "--api", API], { stdin: CODE, fetch: fakeApi(200, { ...REPLY, credential: CODE }) });
		expect(await run(ctx, deps(undefined, [], false, relayAnswering("policy", log)))).toBe(1);
		expect(log).toEqual([]);
		expect(existsSync(uplinkTokenPath(ctx.env))).toBe(false);
		expect(printed(ctx)).toContain("code is spent");
		expect(printed(ctx)).not.toContain(CODE);
	});

	test("a request that may have arrived says the code may be spent; one that never left does not", async () => {
		const failing = async (error: Error) => {
			const ctx = context(["enroll", "--api", API], {
				stdin: CODE,
				fetch: async () => {
					throw error;
				},
			});
			expect(await run(ctx)).toBe(1);
			return printed(ctx);
		};
		expect(await failing(new DOMException("timed out", "TimeoutError"))).toContain("may be spent");
		const refused = Object.assign(new Error("Unable to connect"), { code: "ConnectionRefused" });
		expect(await failing(refused)).not.toContain("may be spent");
	});
});

describe("a runner enrolled as Tailscale only", () => {
	const ADDRESS = "100.101.102.103";
	const status = (state: string) => ({
		stdout: JSON.stringify({ BackendState: state, TailscaleIPs: [ADDRESS, "fd7a:115c:a1e0::1"] }),
	});
	const NOT_CONNECTED = "nobody can use it until you connect Tailscale";

	async function enroll(
		tailscale: Parameters<typeof fakeExec>[0][number][1] | undefined,
		o: { flags?: string[]; network?: unknown } = {}
	) {
		const calls: string[][] = [];
		const ctx = context(["enroll", "--api", API, ...(o.flags ?? [])], {
			stdin: CODE,
			fetch: fakeApi(200, { ...REPLY, network: "network" in o ? o.network : "tailnet" }),
			exec: fakeExec(
				[
					["launchctl print", { stdout: "\tstate = running\n\tpid = 77\n" }],
					["launchctl", {}],
					...(tailscale === undefined ? [] : [["tailscale status", tailscale] as [string, typeof tailscale]]),
				],
				calls
			),
		});
		expect(await run(ctx)).toBe(0);
		return { ctx, calls, text: printed(ctx), lookups: calls.filter((c) => /tailscale/i.test(c[0] ?? "")) };
	}

	test("Tailscale up: says members reach it over the tailnet, never the address", async () => {
		const r = await enroll(status("Running"));
		expect(r.text).toContain("Tailscale only: members reach this Mac over your tailnet");
		expect(r.text).not.toContain(NOT_CONNECTED);
		expect(r.text).not.toContain(ADDRESS);
	});

	test.each([
		["disconnected", status("Stopped")],
		["not installed", undefined],
	])("Tailscale %s: still enrolled, with a warning that nobody can use it yet", async (_what, tailscale) => {
		const r = await enroll(tailscale);
		expect(r.text).toContain(NOT_CONNECTED);
		expect(r.text).not.toContain("members reach this Mac over your tailnet");
		expect(r.text).not.toContain(ADDRESS);
		expect(readEnrollment(r.ctx)?.hostId).toBe("host_1");
		expect(existsSync(servicePaths(r.ctx.env).plist)).toBe(true);
	});

	test("Tailscale does not answer: says how to check, claims nothing", async () => {
		const r = await enroll({ exitCode: 143 });
		expect(r.text).toContain("could not check Tailscale");
		expect(r.text).toContain("warden host doctor");
		expect(r.text).not.toContain(NOT_CONNECTED);
	});

	test.each([
		["up", status("Running")],
		["down", status("Stopped")],
		["not-installed", undefined],
		["unknown", { exitCode: 143 }],
	] as const)("--json: tailscale is %s, one document, no address, nothing new in the pin", async (kind, tailscale) => {
		const r = await enroll(tailscale, { flags: ["--json"] });
		expect(JSON.parse(r.ctx.stdout.join(""))).toMatchObject({ network: "tailnet", tailscale: kind });
		expect(r.text).not.toContain(ADDRESS);
		expect(r.ctx.db.getMeta(ENROLLMENT_META)).not.toContain("tailnet");
	});

	test("the lookup comes after the service starts, and with --no-service too", async () => {
		const { calls } = await enroll(status("Running"));
		const at = (word: string) => calls.findIndex((c) => c.includes(word));
		expect(at("bootstrap")).toBeGreaterThan(-1);
		expect(at("status")).toBeGreaterThan(at("bootstrap"));
		expect((await enroll(undefined, { flags: ["--no-service"] })).text).toContain(NOT_CONNECTED);
	});

	test.each([["any"], [undefined], [null], [7], ["mesh"]])(
		"network %j: through the relay, Tailscale never asked about",
		async (network) => {
			const r = await enroll(status("Running"), { flags: ["--json"], network });
			expect(JSON.parse(r.ctx.stdout.join(""))).toMatchObject({ network: "any", tailscale: null });
			expect(r.lookups).toEqual([]);
			expect(r.text).not.toContain("Tailscale");
		}
	);
});

describe("which warden-api the code goes to", () => {
	const STAGING = "https://api.staging.example.test";
	const OTHER = "https://api.other.example.test";

	function login(ctx: TestContext, name: string, apiUrl: string): void {
		const saved = writeAccount(ctx.env, name, {
			apiUrl,
			token: "session-token",
			user: { id: "u1", email: "u1@example.test" },
			savedAt: 1,
		});
		expect(saved.success).toBe(true);
	}

	async function target(argv: string[], setup: (ctx: TestContext) => void): Promise<string | undefined> {
		const calls: Call[] = [];
		const ctx = context(["enroll", "--no-service", ...argv], { stdin: CODE, fetch: fakeApi(200, REPLY, calls) });
		setup(ctx);
		expect(await run(ctx)).toBe(0);
		expect(JSON.stringify(calls[0]?.init)).not.toContain("session-token");
		return calls[0]?.url.replace("/v1/hosts/enroll", "");
	}

	test("never logged in: the hosted one", async () => {
		expect(await target([], () => undefined)).toBe(DEFAULT_API_URL);
	});

	test("the logged-in account's, without sending its session", async () => {
		expect(await target([], (ctx) => login(ctx, "default", STAGING))).toBe(STAGING);
	});

	test("WARDEN_ACCOUNT picks the account", async () => {
		const url = await target([], (ctx) => {
			login(ctx, "default", STAGING);
			login(ctx, "other", OTHER);
			ctx.env.WARDEN_ACCOUNT = "other";
		});
		expect(url).toBe(OTHER);
	});

	test("$WARDEN_API_URL beats the login, --api beats both", async () => {
		const setup = (ctx: TestContext) => {
			login(ctx, "default", STAGING);
			ctx.env.WARDEN_API_URL = OTHER;
		};
		expect(await target([], setup)).toBe(OTHER);
		expect(await target(["--api", API], setup)).toBe(API);
	});

	test("an unreadable login stops before the code is read, unless --api says where", async () => {
		const damage = (ctx: TestContext) => writeFileSync(credentialsPath(ctx.env), "{");
		const calls: Call[] = [];
		const prompts: string[] = [];
		const ctx = context(["enroll", "--no-service"], { fetch: fakeApi(200, REPLY, calls) });
		damage(ctx);
		expect(await run(ctx, deps(CODE, prompts, true))).toBe(1);
		expect(prompts).toHaveLength(0);
		expect(calls).toHaveLength(0);
		expect(printed(ctx)).toContain("--api <url>");
		expect(await target(["--api", API], damage)).toBe(API);
	});

	test("says which one on stderr before asking for the code; --json stdout stays one document", async () => {
		const ctx = context(["enroll", "--no-service", "--json"]);
		login(ctx, "default", STAGING);
		let before = "";
		const d = deps(CODE, [], true);
		if (d.enroll) {
			d.enroll.readSecret = async () => {
				before = ctx.stderr.join("\n");
				return CODE;
			};
		}
		expect(await run(ctx, d)).toBe(0);
		expect(before).toContain(`enrolling with ${STAGING}`);
		expect(JSON.parse(ctx.stdout.join(""))).toMatchObject({ apiUrl: STAGING });
	});
});

describe("warden host unenroll", () => {
	test("stops and removes the service, deletes the credential and the pin", async () => {
		const ctx = context(["enroll", "--api", API], { stdin: CODE });
		expect(await run(ctx)).toBe(0);
		expect(existsSync(servicePaths(ctx.env).plist)).toBe(true);

		const launchctl: string[][] = [];
		ctx.argv.splice(0, ctx.argv.length, "unenroll", "--json");
		ctx.exec = fakeExec([["launchctl", {}]], launchctl);
		ctx.stdout.length = 0;
		expect(await run(ctx)).toBe(0);
		expect(launchctl).toContainEqual(["launchctl", "bootout", "gui/501/nz.co.warden.host-uplink"]);
		expect(existsSync(servicePaths(ctx.env).plist)).toBe(false);
		expect(existsSync(uplinkTokenPath(ctx.env))).toBe(false);
		expect(readEnrollment(ctx)).toBeUndefined();
		expect(JSON.parse(ctx.stdout.join(""))).toEqual({
			unenrolled: true,
			hostId: "host_1",
			stillListed: true,
			note: STILL_LISTED,
		});
	});

	test("text output says the runner stays listed in the web app", async () => {
		const ctx = context(["enroll", "--api", API, "--no-service"], { stdin: CODE });
		expect(await run(ctx)).toBe(0);
		ctx.argv.splice(0, ctx.argv.length, "unenroll");
		ctx.stdout.length = 0;
		expect(await run(ctx)).toBe(0);
		expect(ctx.stdout.join("\n")).toContain(STILL_LISTED);
	});

	test("nothing enrolled: says so, exit 0", async () => {
		const ctx = context(["unenroll"]);
		expect(await run(ctx)).toBe(0);
		expect(printed(ctx)).toContain("not enrolled");
	});
});

describe("warden host service", () => {
	test("status / stop / start go through launchctl in gui/<uid>", async () => {
		const ctx = context(["enroll", "--api", API, "--no-service"], { stdin: CODE });
		expect(await run(ctx)).toBe(0);

		const calls: string[][] = [];
		ctx.exec = fakeExec(
			[
				["launchctl print", { exitCode: 113 }],
				["launchctl", {}],
			],
			calls
		);
		ctx.argv.splice(0, ctx.argv.length, "service", "status", "--json");
		ctx.stdout.length = 0;
		expect(await run(ctx)).toBe(1);
		expect(JSON.parse(ctx.stdout.join(""))).toMatchObject({ state: { kind: "not-installed" } });

		ctx.argv.splice(0, ctx.argv.length, "service", "start", "--json");
		ctx.stdout.length = 0;
		ctx.exec = fakeExec(
			[
				["launchctl print", { stdout: "\tstate = running\n\tpid = 5\n" }],
				["launchctl", {}],
			],
			calls
		);
		expect(await run(ctx)).toBe(0);
		expect(existsSync(servicePaths(ctx.env).plist)).toBe(true);
		expect(JSON.parse(ctx.stdout.join(""))).toMatchObject({ state: { kind: "running", pid: 5 } });

		ctx.argv.splice(0, ctx.argv.length, "service", "status");
		expect(await run(ctx)).toBe(0);

		ctx.argv.splice(0, ctx.argv.length, "service", "stop");
		expect(await run(ctx)).toBe(0);
		expect(calls).toContainEqual(["launchctl", "bootout", "gui/501/nz.co.warden.host-uplink"]);
	});

	test("restart is start: a loaded agent is booted out and loaded again", async () => {
		const ctx = context(["enroll", "--api", API, "--no-service"], { stdin: CODE });
		expect(await run(ctx)).toBe(0);

		const calls: string[][] = [];
		let loaded = true;
		ctx.exec = async (cmd) => {
			calls.push([...cmd]);
			const verb = cmd[1];
			if (verb === "bootstrap" && loaded) return { exitCode: 5, stdout: "", stderr: "Bootstrap failed: 5" };
			if (verb === "bootstrap") loaded = true;
			if (verb === "bootout") loaded = false;
			return { exitCode: 0, stdout: verb === "print" ? "\tstate = running\n\tpid = 6\n" : "", stderr: "" };
		};
		ctx.argv.splice(0, ctx.argv.length, "service", "restart", "--json");
		ctx.stdout.length = 0;
		expect(await run(ctx)).toBe(0);
		expect(JSON.parse(ctx.stdout.join(""))).toMatchObject({ state: { kind: "running", pid: 6 } });
		const verbs = calls.filter((c) => c[0] === "launchctl").map((c) => c[1]);
		expect(verbs).toEqual(["bootstrap", "print", "bootout", "bootstrap", "print"]);
	});

	test.each(["start", "restart"])("%s when not enrolled points at enroll", async (action) => {
		const ctx = context(["service", action]);
		expect(await run(ctx)).toBe(1);
		expect(printed(ctx)).toContain("warden host enroll");
	});
});

describe("never reachable through the forced command", () => {
	test.each([
		"warden host enroll --json",
		"warden host enroll --token-file /tmp/x --json",
		"warden host unenroll --json",
		"warden host service start --json",
		"warden host service restart --json",
		"warden host service stop --json",
		"warden host service status --json",
		"warden host doctor --json",
		"warden host uplink --token-file /tmp/x",
	])("%s is refused by __host-serve", (line) => {
		expect(checkHostCommand(line).success).toBe(false);
	});
});
