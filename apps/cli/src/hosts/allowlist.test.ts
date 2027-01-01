import { afterAll, describe, expect, test } from "bun:test";
import { Command, type CommandUnknownOpts } from "@commander-js/extra-typings";
import { shellQuote } from "@delacour/warden-core/shell-words";
import { createDevicePerf } from "@delacour/warden-e2e/perf/device-perf";
import { buildProgram } from "../command";
import { COMMANDS } from "../commands/registry";
import { testContext } from "../testing";
import {
	type CommandRule,
	checkHostCommand,
	DEFAULT_REMOTE_TTL_MAX_MS,
	type FlagRule,
	HOST_COMMANDS,
	REDACTED,
	REMOTE_TTL_MIN_MS,
	redactArgv,
	SERVED_FLAGS,
	UNSERVED_SUBCOMMANDS,
} from "./allowlist";
import { hostClaimArgs, remoteTtl } from "./claim";

const ok = (line: string) => checkHostCommand(line);

describe("checkHostCommand", () => {
	test("the allowed subcommands with --json pass, without the leading warden", () => {
		expect(ok("warden version --json")).toEqual({
			success: true,
			data: { argv: ["version", "--json"], name: "version", path: "version", positionals: [], values: {} },
		});
		expect(ok("warden claim ios --json --idempotency-key k1 --ttl 90s")).toMatchObject({
			success: true,
			data: { name: "claim", argv: ["claim", "ios", "--json", "--idempotency-key", "k1", "--ttl", "90s"] },
		});
		for (const line of [
			"warden heartbeat L1 L2 --json",
			"warden release L1 --json",
			"warden ls --json",
			"warden doctor --leases --json",
			"warden doctor --json",
			"/Users/x/.local/bin/warden ls --json",
			"warden port claim --from 8091 --ttl 90s --json",
			"warden port release --lease P1 --json",
			"warden __host-tunnel --port 8091 --lease P1 --json",
			// a bare Android app's forward is pinned to 8081
			"warden port claim --from 8081 --ttl 90s --json",
			"warden __host-tunnel --port 8081 --lease P1 --json",
		]) {
			expect(ok(line).success).toBe(true);
		}
	});

	test("__driver-serve needs no --json (stdout is the protocol)", () => {
		expect(ok("warden __driver-serve --lease L1")).toMatchObject({ success: true, data: { name: "__driver-serve" } });
	});

	test("__device-stream needs no --json (stdout is the stream's signalling) and takes its ICE flags", () => {
		expect(ok("warden __device-stream --lease L1 --ice lan --fps 60")).toMatchObject({
			success: true,
			data: { name: "__device-stream", argv: ["__device-stream", "--lease", "L1", "--ice", "lan", "--fps", "60"] },
		});
		expect(ok("warden __device-stream --check")).toMatchObject({ success: true });
		expect(ok("warden __device-stream --lease L1 --ice auto --ice-servers-stdin --watch")).toMatchObject({
			success: true,
			data: { argv: ["__device-stream", "--lease", "L1", "--ice", "auto", "--ice-servers-stdin", "--watch"] },
		});
		const servers = `'[{"urls":"turn:t.example:3478","username":"u","credential":"c"}]'`;
		const byo = ok(`warden __device-stream --lease L1 --ice-servers ${servers}`);
		expect(byo.success && byo.data.argv.at(-1)).toBe(
			'[{"urls":"turn:t.example:3478","username":"u","credential":"c"}]'
		);
		expect(ok("warden __device-stream --lease L1 --ice-servers $(cat creds)").success).toBe(false);
	});

	test("a refused --ice-servers value is never echoed (it holds TURN credentials)", () => {
		const r = ok(`warden __device-stream --lease L1 --ice-servers '[{"urls":"turn:t:3478","credential":"s3cr$t"}]'`);
		expect(r.success).toBe(false);
		expect(!r.success && r.error).toContain("--ice-servers");
		expect(!r.success && r.error).not.toContain("s3cr");
	});

	test("anything else is refused", () => {
		for (const line of [
			"",
			"bash",
			"sh -c 'rm -rf ~'",
			"warden",
			"warden gc --json",
			"warden host grant --key x --json",
			"warden sim delete --json",
			"warden claim ios",
			"warden doctor --fix --json",
			"warden doctor --fetch-helper --json",
			"warden release --session other --json",
			"warden heartbeat --session other --json",
			"warden release --all --json",
			"warden ls --json; rm -rf /",
			"warden 'ls",
			"warden __host-serve --key x",
			"warden port release 8091 --force --json",
			"warden port claim",
		]) {
			expect(ok(line).success).toBe(false);
		}
	});

	test("a refusal says which subcommands are allowed", () => {
		const r = ok("warden gc --json");
		expect(!r.success && r.error).toContain("not allowed");
		expect(!r.success && r.error).toContain("claim");
	});

	test("passthrough commands (warden host run): only their listed subcommands, --json optional", () => {
		for (const line of [
			"warden perf metrics --lease R1",
			"warden perf start --lease R1 --json",
			"warden golden ls",
			"warden golden ensure --json",
			"warden builds ls",
			"warden capacity",
			"warden queue --json",
			"warden __host-send --perf 20261220-101500-abcdef",
		]) {
			expect(ok(line).success).toBe(true);
		}
		for (const line of [
			"warden golden prune",
			"warden builds rm abc",
			"warden builds import /tmp/x.app",
			"warden builds",
			"warden perf start --udid U1",
			"warden perf start --claim",
			"warden perf start --lease R1 --allow-mutate-foreign",
		]) {
			expect(ok(line).success).toBe(false);
		}
		expect(ok("warden golden prune").success === false && ok("warden golden prune")).toMatchObject({
			error: expect.stringContaining("golden prune"),
		});
	});
});

describe("redactArgv", () => {
	test("hides the value of --ice-servers, as its own word or after =", () => {
		expect(
			redactArgv(["__device-stream", "--lease", "L1", "--ice-servers", '[{"credential":"c"}]', "--fps", "60"])
		).toEqual(["__device-stream", "--lease", "L1", "--ice-servers", REDACTED, "--fps", "60"]);
		expect(redactArgv(["__device-stream", '--ice-servers=[{"credential":"c"}]'])).toEqual([
			"__device-stream",
			`--ice-servers=${REDACTED}`,
		]);
	});

	test("a value split on whitespace (the raw ssh line) is hidden up to the next flag", () => {
		expect(
			redactArgv(["__device-stream", "--ice-servers", '[{"urls":', '"turn:t",', '"credential":"c"}]', "--fps", "60"])
		).toEqual(["__device-stream", "--ice-servers", REDACTED, "--fps", "60"]);
	});

	test("anything else is left alone", () => {
		expect(redactArgv(["claim", "ios", "--json"])).toEqual(["claim", "ios", "--json"]);
	});
});

describe("per-command flag allow-lists", () => {
	const refused = (line: string) => {
		const r = checkHostCommand(line);
		expect(r.success, line).toBe(false);
		return r.success ? "" : r.error;
	};

	test("text a terminal acts on or that reorders a line is refused in a label", () => {
		for (const bad of ["\u009b2J", "a\u0085b", "a\u009db", "x\u202egnp", "a\u2066b\u2069", "a\u2028b", "a\u2029b"]) {
			refused(`warden claim ios --json --label ${bad}`);
		}
		expect(checkHostCommand("warden claim ios --json --label héllo-שלום-你好").success).toBe(true);
	});

	test("RSEC-5 lines are refused", () => {
		for (const line of [
			"warden claim ios --ttl 365d --json --remote",
			"warden claim ios --remote --json",
			"warden claim ios --host x --json",
			"warden claim ios --view --json",
			"warden claim ios --adopt --json",
			"warden claim ios --physical --json",
			"warden claim ios --serial S --json",
			"warden claim ios --udid U --json",
			"warden perf start --lease a --lease b",
			"warden perf js --lease L1 --metro http://169.254.169.254",
			"warden perf crashes --lease L1 --dsym /tmp/x.dSYM",
			"warden perf native record --lease L1 --analyze /tmp/x.trace",
			"warden perf tools install xctrace --yes",
			"warden ls --hosts --json",
		]) {
			refused(line);
		}
	});

	test("an unknown flag is refused with a fixed message naming the command and flag", () => {
		expect(refused("warden claim ios --json --bogus")).toBe("refused: `claim --bogus` is not allowed over warden host");
		expect(refused("warden port claim --json --force")).toBe(
			"refused: `port claim --force` is not allowed over warden host"
		);
		expect(refused("warden claim ios --json -x")).toBe("refused: `claim -x` is not allowed over warden host");
		expect(refused("warden ls --json --remote=1")).toBe("refused: `ls --remote` is not allowed over warden host");
	});

	test("a repeated flag is refused, either form", () => {
		expect(refused("warden claim ios --json --label a --label b")).toBe(
			"refused: `claim --label` is given more than once over warden host"
		);
		refused("warden claim ios --json --json");
		refused("warden __driver-serve --lease L1 --lease=L2");
	});

	test("a switch takes no value; a value flag needs one that fits its rule", () => {
		refused("warden ls --json=1");
		refused("warden claim ios --json --label");
		refused("warden claim ios --json --count 0");
		refused("warden claim ios --json --count 99");
		refused("warden claim ios --json --count two");
		refused("warden claim mac --json");
		refused("warden claim ios android --json");
		refused("warden claim --json");
		refused("warden release --json");
		refused("warden __driver-serve --lease ../x");
		refused("warden __host-tunnel --port 80 --lease P1 --json");
		refused("warden __host-forward --port 80 --lease P1");
		refused("warden __host-forward --port 8091 --lease ../x");
		refused("warden __host-recv --hash abc --name ../x.app --json");
		refused("warden __device-stream --lease L1 --ice-servers notjson");
		refused("warden __device-stream --lease L1 --ice bogus");
		refused("warden __host-send --perf latest");
		refused("warden claim ios --json --label --remote");
	});

	test("--ttl is clamped to the host's cap and floor, and the cap reads WARDEN_REMOTE_TTL_MAX", () => {
		const argv = (line: string, opts?: Parameters<typeof checkHostCommand>[1]) => {
			const r = checkHostCommand(line, opts);
			return r.success ? r.data.argv : [r.error];
		};
		expect(DEFAULT_REMOTE_TTL_MAX_MS).toBe(10 * 60_000);
		expect(argv("warden claim ios --json --ttl 365d")).toEqual([
			"claim",
			"ios",
			"--json",
			"--ttl",
			`${DEFAULT_REMOTE_TTL_MAX_MS / 1000}s`,
		]);
		expect(argv("warden claim ios --json --ttl=2h")).toEqual(["claim", "ios", "--json", "--ttl", "600s"]);
		expect(argv("warden claim ios --json --ttl 90s")).toContain("90s");
		expect(argv("warden claim ios --json --ttl 1s")).toContain(`${REMOTE_TTL_MIN_MS / 1000}s`);
		expect(argv("warden port claim --from 8091 --ttl 1d --json")).toContain("600s");
		expect(argv("warden claim ios --json --ttl 30m", { ttlMaxMs: 3_600_000 })).toContain("30m");
		expect(argv("warden claim ios --json --ttl soon")[0]).toContain("refused");
	});

	test("every command the laptop sends still passes (ssh path unchanged)", () => {
		for (const line of [
			"warden version --json",
			"warden claim ios --json --idempotency-key 5f1c-aa --ttl 90s --label my-run --profile iphone-16 --runtime 18.2 --count 2 --max 3 --no-wait --priority high",
			"warden claim android --json --idempotency-key k --ttl 90s --wait 5m",
			"warden heartbeat L1 L2 --json",
			"warden release L1 L2 --json --shutdown",
			"warden ls --json",
			"warden doctor --leases --json",
			"warden port claim --from 8091 --ttl 90s --json",
			"warden port release --lease P1 --json",
			"warden port ls --json",
			"warden __driver-serve --lease L1",
			"warden __device-stream --lease L1 --ice lan --fps 60",
			"warden __device-stream --lease L1 --ice turn --ice-servers-stdin --watch",
			"warden __device-stream --check",
			"warden __host-recv --hash 0123abcdef --name My_App.app --check --json",
			"warden __host-recv --hash 0123abcdef --name app-release.apk --json",
			"warden __host-tunnel --port 8091 --lease P1 --json",
			"warden __host-forward --port 8091 --lease P1",
			"warden __host-forward --check",
			"warden __host-send --perf 20261220-101500-abcdef",
			"warden capacity --json",
			"warden queue",
			"warden golden ls --platform ios --json",
			"warden golden ensure --platform android --profile pixel --json",
			"warden builds ls --json",
			"warden perf start --lease L1 --js --react --metrics --frames --logs --max-duration 5m --app com.x.y",
			"warden perf start --lease L1 --native simpleperf --json",
			"warden perf stop --lease L1 --no-analyze --json",
			"warden perf record --lease L1 --duration 30s --all",
			"warden perf mark --lease L1 after login",
			"warden perf metrics --lease L1 --interval 1s --duration 10s",
			"warden perf memory --lease L1 --snapshot",
			"warden perf frames --lease L1 --reset",
			"warden perf startup --lease L1 --cold --runs 3",
			"warden perf js --lease L1 --duration 5s --sampling-interval 100",
			"warden perf heap snapshot --lease L1",
			"warden perf react --lease L1 --duration 5s --take-over",
			"warden perf react start --lease L1",
			"warden perf react stop --lease L1 --json",
			"warden perf native record --lease L1 --duration 10s --leaks",
			"warden perf logs --lease L1 --level error --grep crash --since 5m --lines 100",
			"warden perf crashes --lease L1 --since 1h --symbolicate",
			"warden perf doctor --lease L1 --json",
			"warden perf report 20261220-101500-abcdef --full --json",
			"warden perf query 20261220-101500-abcdef commits --by component --top --limit 5",
			"warden perf diff 20261220-101500-abcdef 20261220-111500-abcdef --fail-on regress --threshold 10",
			"warden perf ls --devices --json",
			"warden perf tools install xctrace --json",
		]) {
			const r = checkHostCommand(line);
			expect(r.success ? "ok" : r.error, line).toBe("ok");
		}
	});
});

const programCtx = testContext([]);
afterAll(() => programCtx.cleanup());
const served: readonly string[] = HOST_COMMANDS;
const program = buildProgram(
	await Promise.all(COMMANDS.filter((e) => served.includes(e.name)).map((e) => e.load())),
	[],
	programCtx
);

describe("the laptop's claim argv builder only emits allowed flags", () => {
	test("every flag hostClaimArgs can emit passes the claim entry", () => {
		const full = hostClaimArgs({
			profile: "iphone-16",
			runtime: "18.2",
			count: "2",
			max: "3",
			wait: "5m",
			priority: "low",
		});
		const noWait = hostClaimArgs({ wait: false });
		for (const extra of [full, noWait]) {
			const line = [
				"warden",
				"claim",
				"ios",
				"--json",
				"--idempotency-key",
				"k1",
				"--ttl",
				remoteTtl({}),
				"--label",
				"x",
				...extra,
			];
			const r = checkHostCommand(line.join(" "));
			expect(r.success ? "ok" : r.error).toBe("ok");
		}
	});
});

describe("the table keeps up with the commands' real flags", () => {
	const node = (path: string): CommandUnknownOpts | undefined => {
		let at: CommandUnknownOpts | undefined = program;
		for (const word of path.split(" ")) at = at?.commands.find((c) => c.name() === word);
		return at;
	};
	const realFlags = (cmd: CommandUnknownOpts) => cmd.options.flatMap((o) => (o.long ? [o.long] : [])).sort();

	test("every served command is registered", () => {
		expect(HOST_COMMANDS.filter((name) => node(name) === undefined)).toEqual([]);
	});

	test("every table entry lists exactly its command's flags, each allowed or refused", () => {
		const drift = Object.entries(SERVED_FLAGS).flatMap(([path, rule]) => {
			const cmd = node(path);
			if (cmd === undefined) return [`${path}: no such command`];
			const listed = [...Object.keys(rule.flags), ...rule.refused].sort();
			const real = realFlags(cmd);
			const missing = real.filter((f) => !listed.includes(f)).map((f) => `${path} ${f}: no table entry`);
			const stale = listed.filter((f) => !real.includes(f)).map((f) => `${path} ${f}: not a flag of the command`);
			return [...missing, ...stale];
		});
		expect(drift).toEqual([]);
	});

	/** how commander reads a flag: alone, with one value, with an optional value, or with every word up to the next flag */
	const realArity = (cmd: CommandUnknownOpts, flag: string): string => {
		const option = cmd.options.find((o) => o.long === flag);
		if (option === undefined) return "missing";
		if (option.variadic) return "variadic";
		return option.required ? "value" : option.optional ? "optional" : "switch";
	};
	const tableArity = (rule: FlagRule): string =>
		rule.kind === "value" && rule.variadic === true ? "variadic" : rule.kind;

	test("every allowed flag takes a value the way its command reads one", () => {
		const drift = Object.entries(SERVED_FLAGS).flatMap(([path, rule]: [string, CommandRule]) => {
			const cmd = node(path);
			if (cmd === undefined) return [];
			return Object.entries(rule.flags)
				.map(([flag, flagRule]) => ({ flag, table: tableArity(flagRule), real: realArity(cmd, flag) }))
				.filter((f) => f.real !== "missing" && f.table !== f.real)
				.map((f) => `${path} ${f.flag}: the table says ${f.table}, the command reads ${f.real}`);
		});
		expect(drift).toEqual([]);
	});

	test("the table allows no more arguments than its command takes, and no fewer than it needs", () => {
		const drift = Object.entries(SERVED_FLAGS).flatMap(([path, rule]: [string, CommandRule]) => {
			const cmd = node(path);
			if (cmd === undefined) return [];
			const args = cmd.registeredArguments;
			const most = args.some((a) => a.variadic) ? Number.POSITIVE_INFINITY : args.length;
			const least = args.filter((a) => a.required).length;
			const { min, max } = rule.positionals;
			return [
				...(max > most ? [`${path}: the table allows ${max} arguments, the command takes ${most}`] : []),
				...(min < least ? [`${path}: the table allows ${min} arguments, the command needs ${least}`] : []),
			];
		});
		expect(drift).toEqual([]);
	});

	test("a variadic flag is passed on joined to its one value, so the command cannot take the words after it", () => {
		const got = checkHostCommand("port release --json --lease l_abc 5000 6000");
		expect(got.success && got.data.argv).toEqual(["port", "release", "--json", "--lease=l_abc", "5000", "6000"]);
		expect(got.success && got.data.positionals).toEqual(["5000", "6000"]);
		expect(got.success && got.data.values["--lease"]).toBe("l_abc");
		// commander, given the same words: the lease flag holds one id and the ports stay arguments
		const release = new Command()
			.option("--json")
			.option("--lease <id...>")
			.argument("[ports...]")
			.action(() => undefined);
		release.parse(got.success ? got.data.argv.slice(2) : [], { from: "user" });
		expect(release.opts().lease).toEqual(["l_abc"]);
		expect(release.args).toEqual(["5000", "6000"]);
	});

	test("every subcommand of a served command is in the table or deliberately not served", () => {
		const walk = (cmd: CommandUnknownOpts, path: string): string[] =>
			cmd.commands
				.filter((c) => c.name() !== "help")
				.flatMap((c) => {
					const p = `${path} ${c.name()}`;
					return [p, ...walk(c, p)];
				});
		const missing = HOST_COMMANDS.flatMap((name) => {
			const cmd = node(name);
			return cmd ? walk(cmd, name) : [];
		}).filter((p) => !(p in SERVED_FLAGS) && !UNSERVED_SUBCOMMANDS.includes(p));
		expect(missing).toEqual([]);
	});
});

describe("device.perf in a spec", () => {
	test("every warden perf command it sends a host is one the host serves", async () => {
		const lines: string[] = [];
		const perf = createDevicePerf({
			exec: async (argv) => {
				if (argv[0] === "--host") lines.push(["warden", ...argv.slice(2)].map(shellQuote).join(" "));
				const result = { sessionId: "20261220-101500-abcdef", report: { metrics: {} } };
				return { code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "" };
			},
			udid: "U1",
			budgets: {},
			attemptDir: () => undefined,
			host: { name: "mini", lease: "R1", app: "com.acme.app" },
		});
		await perf.start({
			js: true,
			react: true,
			native: "perfetto",
			metrics: true,
			frames: true,
			logs: true,
			relaunch: true,
			maxDurationMs: 45_000,
		});
		await perf.start({ all: true, native: true, reset: true });
		await perf.mark("add todo");
		await perf.stop();
		expect(lines).toHaveLength(4);
		for (const line of lines) expect({ line, ...checkHostCommand(line) }).toMatchObject({ line, success: true });
	});
});
