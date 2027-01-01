import { parseDuration } from "@delacour/warden-core/duration";
import { err, ok, type Result } from "@delacour/warden-types/result";
import { shellSplit } from "./ssh";

/**
 * What a laptop may run on a host through its forced command (`__host-serve`). The command line arrives in
 * `SSH_ORIGINAL_COMMAND` (or a relay channel's `cmd`); it is split here and run as an argv (never through a shell).
 *
 * {@link SERVED_FLAGS} is the whole surface: one entry per served command path, naming every flag the command
 * accepts here with the rule its value must meet, and every flag of the command that is refused. A flag in neither
 * list is refused too, and `allowlist.test.ts` fails when a served command gains a flag that has no entry, so the
 * table cannot fall behind the CLI. A repeated flag is refused; `--ttl` is clamped to the host's cap.
 */

/** What a flag's (or positional's) value must look like. */
export type ValueRule =
	/** a lease, idempotency key or hash: letters, digits, `.` `_` `:` `-`, not starting with a punctuation mark */
	| { kind: "id" }
	/** a perf session id as `perf start` writes it (`YYYYMMDD-HHMMSS-xxxxxx`): never `latest` or a prefix */
	| { kind: "session" }
	| { kind: "int"; min: number; max: number }
	/** a TCP port above the privileged range */
	| { kind: "port" }
	| { kind: "duration"; maxMs: number }
	/** a lease TTL: clamped to the host's floor and cap, never refused for being long */
	| { kind: "ttl" }
	| { kind: "enum"; values: readonly string[] }
	/** printable text, no control characters, not starting with `-` */
	| { kind: "text"; max: number }
	/** one path segment: no `/`, not starting with `.` */
	| { kind: "filename" }
	| { kind: "json"; max: number };

export type FlagRule =
	| { kind: "switch" }
	/**
	 * `variadic`: the command declares the flag `<value...>` and would take every word up to the next flag. Served,
	 * it takes one value, passed on joined (`--flag=value`), so the words after it stay arguments, as checked here.
	 */
	| { kind: "value"; value: ValueRule; variadic?: true }
	/** `--flag` alone or `--flag <value>` (commander's `[value]`) */
	| { kind: "optional"; value: ValueRule };

export type CommandRule = {
	/** `required`: refused without `--json` (stdout is parsed by the laptop) */
	json: "required" | "optional" | "none";
	flags: Readonly<Record<string, FlagRule>>;
	/** the command's flags that are never served: listed so the drift test knows they were weighed */
	refused: readonly string[];
	positionals: { min: number; max: number; value: ValueRule };
};

/** a lease outlives a lost laptop by at most this long unless the host raises it (`WARDEN_REMOTE_TTL_MAX`) */
export const DEFAULT_REMOTE_TTL_MAX_MS = 10 * 60_000;
/** below this a lease could lapse between two 30 s heartbeats */
export const REMOTE_TTL_MIN_MS = 60_000;
/** the most devices one served claim may ask for (`--count`, `--max`) */
export const SERVED_DEVICE_CAP = 8;

const SWITCH: FlagRule = { kind: "switch" };
const value = (rule: ValueRule): FlagRule => ({ kind: "value", value: rule });
const ID = value({ kind: "id" });
const TEXT = value({ kind: "text", max: 128 });
const NONE = { min: 0, max: 0, value: { kind: "id" } } as const;
const upTo = (maxMs: number) => value({ kind: "duration", maxMs });
const MINUTES_30 = 30 * 60_000;

/** `--json` / `--lease` / `--app` / `--timeout`: what every device-bound `perf` subcommand may take */
const PERF_DEVICE: Record<string, FlagRule> = {
	"--json": SWITCH,
	"--lease": ID,
	"--app": TEXT,
	"--timeout": upTo(MINUTES_30),
};
/** a perf device is picked by `--lease` only, which `__host-serve` holds to the caller's own */
const PERF_DEVICE_REFUSED = [
	"--udid",
	"--serial",
	"--claim",
	"--platform",
	"--physical",
	"--profile",
	"--runtime",
	"--force",
	"--allow-mutate-foreign",
] as const;
const PERF_CAPTURE: Record<string, FlagRule> = {
	"--js": SWITCH,
	"--react": SWITCH,
	"--native": { kind: "optional", value: { kind: "enum", values: ["perfetto", "simpleperf", "xctrace"] } },
	"--metrics": SWITCH,
	"--frames": SWITCH,
	"--logs": SWITCH,
	"--all": SWITCH,
	"--relaunch": SWITCH,
	"--reset": SWITCH,
	"--max-duration": upTo(MINUTES_30),
};

function perfDevice(
	flags: Record<string, FlagRule>,
	refused: readonly string[] = [],
	positionals: CommandRule["positionals"] = NONE
): CommandRule {
	return {
		json: "optional",
		flags: { ...PERF_DEVICE, ...flags },
		refused: [...PERF_DEVICE_REFUSED, ...refused],
		positionals,
	};
}

const SESSION_ARG = { kind: "session" } as const;
const LEASE_IDS = { min: 1, max: 64, value: { kind: "id" } } as const;
const PLATFORM = { kind: "enum", values: ["ios", "android"] } as const;

export const SERVED_FLAGS = {
	version: { json: "required", flags: { "--json": SWITCH }, refused: [], positionals: NONE },
	claim: {
		json: "required",
		flags: {
			"--json": SWITCH,
			"--idempotency-key": ID,
			"--ttl": value({ kind: "ttl" }),
			"--label": TEXT,
			"--profile": TEXT,
			"--runtime": TEXT,
			"--count": value({ kind: "int", min: 1, max: SERVED_DEVICE_CAP }),
			"--max": value({ kind: "int", min: 1, max: SERVED_DEVICE_CAP }),
			"--wait": upTo(MINUTES_30),
			"--no-wait": SWITCH,
			"--priority": value({ kind: "enum", values: ["interactive", "high", "normal", "low"] }),
		},
		refused: [
			"--adopt",
			"--headless",
			"--no-headless",
			"--slim",
			"--no-slim",
			"--biometrics",
			"--camera",
			"--physical",
			"--serial",
			"--udid",
			"--remote",
			"--view",
			"--host",
		],
		positionals: { min: 1, max: 1, value: PLATFORM },
	},
	heartbeat: {
		json: "required",
		flags: { "--json": SWITCH },
		refused: ["--udid", "--mine", "--label", "--session"],
		positionals: LEASE_IDS,
	},
	release: {
		json: "required",
		flags: { "--json": SWITCH, "--shutdown": SWITCH },
		refused: ["--all", "--udid", "--mine", "--label", "--session", "--bad", "--no-shutdown"],
		positionals: LEASE_IDS,
	},
	ls: { json: "required", flags: { "--json": SWITCH }, refused: ["--hosts"], positionals: NONE },
	doctor: {
		json: "required",
		flags: { "--json": SWITCH, "--leases": SWITCH },
		refused: ["--fix", "--fetch-helper"],
		positionals: NONE,
	},
	"port claim": {
		json: "required",
		flags: {
			"--json": SWITCH,
			"--from": value({ kind: "port" }),
			"--span": value({ kind: "int", min: 1, max: 100 }),
			"--count": value({ kind: "int", min: 1, max: SERVED_DEVICE_CAP }),
			"--ttl": value({ kind: "ttl" }),
			"--label": TEXT,
		},
		refused: [],
		positionals: NONE,
	},
	"port release": {
		json: "required",
		flags: { "--json": SWITCH, "--lease": { kind: "value", value: { kind: "id" }, variadic: true } },
		refused: ["--mine", "--force"],
		positionals: { min: 0, max: 16, value: { kind: "port" } },
	},
	"port ls": { json: "required", flags: { "--json": SWITCH }, refused: [], positionals: NONE },
	"__driver-serve": { json: "none", flags: { "--lease": ID }, refused: [], positionals: NONE },
	/** NDJSON signalling on stdio (its own protocol, never --json); the lease is held to the caller's by the command */
	"__device-stream": {
		json: "none",
		flags: {
			"--lease": ID,
			"--ice": value({ kind: "enum", values: ["auto", "lan", "turn"] }),
			"--ice-servers": value({ kind: "json", max: 8192 }),
			"--ice-servers-stdin": SWITCH,
			"--watch": SWITCH,
			"--fps": value({ kind: "int", min: 1, max: 120 }),
			"--check": SWITCH,
		},
		refused: [],
		positionals: NONE,
	},
	"__host-recv": {
		json: "required",
		flags: { "--json": SWITCH, "--hash": ID, "--name": value({ kind: "filename" }), "--check": SWITCH },
		refused: [],
		positionals: NONE,
	},
	"__host-tunnel": {
		json: "required",
		flags: { "--json": SWITCH, "--port": value({ kind: "port" }), "--lease": ID },
		refused: [],
		positionals: NONE,
	},
	/** its stdout is the forward's own protocol, never --json; port and lease are held to the caller's by the command */
	"__host-forward": {
		json: "none",
		flags: { "--port": value({ kind: "port" }), "--lease": ID, "--check": SWITCH },
		refused: [],
		positionals: NONE,
	},
	"__host-send": { json: "none", flags: { "--perf": value(SESSION_ARG) }, refused: [], positionals: NONE },
	capacity: { json: "optional", flags: { "--json": SWITCH }, refused: [], positionals: NONE },
	queue: { json: "optional", flags: { "--json": SWITCH }, refused: [], positionals: NONE },
	"golden ls": {
		json: "optional",
		flags: { "--json": SWITCH, "--platform": value(PLATFORM) },
		refused: [],
		positionals: NONE,
	},
	"golden ensure": {
		json: "optional",
		flags: { "--json": SWITCH, "--platform": value(PLATFORM), "--profile": TEXT, "--runtime": TEXT },
		refused: [],
		positionals: NONE,
	},
	"builds ls": { json: "optional", flags: { "--json": SWITCH }, refused: [], positionals: NONE },
	"perf start": perfDevice({ ...PERF_CAPTURE, "--join": SWITCH }, ["--yes"]),
	"perf stop": perfDevice({ "--no-analyze": SWITCH }, ["--yes"]),
	"perf record": perfDevice({ ...PERF_CAPTURE, "--duration": upTo(MINUTES_30), "--no-analyze": SWITCH }, ["--yes"]),
	"perf mark": perfDevice({}, [], { min: 1, max: 16, value: { kind: "text", max: 64 } }),
	"perf metrics": perfDevice({ "--interval": upTo(60_000), "--duration": upTo(MINUTES_30), "--watch": SWITCH }),
	"perf memory": perfDevice({ "--snapshot": SWITCH }),
	"perf frames": perfDevice({ "--reset": SWITCH }),
	"perf startup": perfDevice({
		"--cold": SWITCH,
		"--warm": SWITCH,
		"--runs": value({ kind: "int", min: 1, max: 20 }),
		"--method": value({ kind: "text", max: 32 }),
	}),
	"perf js": perfDevice(
		{ "--duration": upTo(MINUTES_30), "--sampling-interval": value({ kind: "int", min: 1, max: 1_000_000 }) },
		["--metro"]
	),
	"perf heap snapshot": perfDevice({}, ["--metro"]),
	"perf react": perfDevice({ "--duration": upTo(MINUTES_30), "--take-over": SWITCH }, ["--metro"]),
	"perf react start": perfDevice({ "--take-over": SWITCH }, ["--metro"]),
	"perf react stop": perfDevice({ "--take-over": SWITCH }, ["--metro"]),
	"perf native": perfDevice(
		{
			"--duration": upTo(MINUTES_30),
			"--leaks": SWITCH,
			"--skip-analysis": SWITCH,
			"--flavor": value({ kind: "enum", values: ["perfetto", "simpleperf"] }),
		},
		["--analyze", "--yes"],
		{ min: 1, max: 1, value: { kind: "text", max: 32 } }
	),
	"perf logs": perfDevice({
		"--follow": SWITCH,
		"--level": value({ kind: "text", max: 16 }),
		"--grep": value({ kind: "text", max: 256 }),
		"--since": value({ kind: "text", max: 32 }),
		"--lines": value({ kind: "int", min: 1, max: 100_000 }),
	}),
	"perf crashes": perfDevice({ "--since": value({ kind: "text", max: 32 }), "--symbolicate": SWITCH }, ["--dsym"]),
	"perf doctor": perfDevice({}),
	/** session reads: an explicit id of a session the caller started here (`__host-serve` checks its recorded owner) */
	"perf report": {
		json: "optional",
		flags: { "--json": SWITCH, "--full": SWITCH, "--rebuild": SWITCH },
		refused: [...PERF_DEVICE_REFUSED, "--lease", "--app", "--timeout"],
		positionals: { min: 1, max: 1, value: SESSION_ARG },
	},
	"perf query": {
		json: "optional",
		flags: {
			"--json": SWITCH,
			"--by": value({ kind: "enum", values: ["component", "window", "index", "cascade"] }),
			"--top": SWITCH,
			"--window": value({ kind: "text", max: 32 }),
			"--tree": SWITCH,
			"--worst": SWITCH,
			"--size": value({ kind: "text", max: 32 }),
			"--index": value({ kind: "int", min: 0, max: 1_000_000 }),
			"--limit": value({ kind: "int", min: 1, max: 10_000 }),
		},
		refused: [...PERF_DEVICE_REFUSED, "--lease", "--app", "--timeout", "--rerun", "--yes"],
		positionals: { min: 2, max: 6, value: { kind: "text", max: 64 } },
	},
	"perf diff": {
		json: "optional",
		flags: {
			"--json": SWITCH,
			"--fail-on": value({ kind: "enum", values: ["regress"] }),
			"--threshold": value({ kind: "text", max: 16 }),
		},
		refused: [],
		positionals: { min: 2, max: 2, value: SESSION_ARG },
	},
	/** the device list only: the session list would name every owner's sessions */
	"perf ls": {
		json: "optional",
		flags: { "--json": SWITCH, "--devices": SWITCH },
		refused: ["--device"],
		positionals: NONE,
	},
	"perf tools install": {
		json: "optional",
		flags: { "--json": SWITCH },
		refused: ["--yes"],
		positionals: { min: 1, max: 1, value: { kind: "text", max: 32 } },
	},
} as const satisfies Record<string, CommandRule>;

export type ServedPath = keyof typeof SERVED_FLAGS;

/** Subcommands of a served command that are never served (they write, delete or read outside the caller's leases). */
export const UNSERVED_SUBCOMMANDS: readonly string[] = [
	"perf heap",
	"perf heap diff",
	"perf tools",
	"golden key",
	"golden export",
	"golden import",
	"golden prune",
	"builds prune",
	"builds rm",
	"builds path",
	"builds import",
];

const served = (path: string): path is ServedPath => Object.hasOwn(SERVED_FLAGS, path);

/** First words of the served paths: the commands `__host-serve` may run at all. */
export const HOST_COMMANDS: readonly string[] = [
	...new Set(Object.keys(SERVED_FLAGS).map((p) => p.split(" ")[0] ?? p)),
];

/**
 * An allowed command: `argv` to run (values normalised, a TTL clamped), the served `path` it matched, its
 * positionals and the value each value flag was given.
 */
export type HostCommand = {
	name: string;
	path: ServedPath;
	argv: string[];
	positionals: string[];
	values: Record<string, string>;
};

/** `WARDEN_REMOTE_TTL_MAX` on the host (a duration), else {@link DEFAULT_REMOTE_TTL_MAX_MS}; never below the floor. */
export function remoteTtlMaxMs(env: Record<string, string | undefined>): number {
	const raw = env.WARDEN_REMOTE_TTL_MAX?.trim();
	const parsed = raw ? parseDuration(raw) : undefined;
	const max = parsed?.success ? parsed.data : DEFAULT_REMOTE_TTL_MAX_MS;
	return Math.max(max, REMOTE_TTL_MIN_MS);
}

export type CheckOptions = { ttlMaxMs?: number };

/** `raw` as a served lease TTL: clamped into [{@link REMOTE_TTL_MIN_MS}, `maxMs`]; undefined when it is no duration. */
export function clampTtl(raw: string, maxMs: number): string | undefined {
	const d = parseDuration(raw);
	if (!d.success) return undefined;
	const max = Math.max(maxMs, REMOTE_TTL_MIN_MS);
	const clamped = Math.min(Math.max(d.data, REMOTE_TTL_MIN_MS), max);
	return clamped === d.data ? raw : `${Math.ceil(clamped / 1000)}s`;
}

const SHELL_META = /[;&|`$<>\n\r\\]/;

/** Flags whose value is a secret (TURN credentials): never echoed in a refusal or written to the serve log. */
const SECRET_FLAGS = ["--ice-servers"] as const;
export const REDACTED = "<redacted>";

/**
 * `argv` with every secret flag's value replaced by {@link REDACTED}: `--flag value` and `--flag=value`. A value split on
 * whitespace (the raw ssh line) is hidden up to the next word that starts with `--`.
 */
export function redactArgv(argv: readonly string[]): string[] {
	const out: string[] = [];
	let hiding = false;
	for (const word of argv) {
		if (hiding && !word.startsWith("--")) {
			if (out.at(-1) !== REDACTED) out.push(REDACTED);
			continue;
		}
		hiding = false;
		const flag = SECRET_FLAGS.find((f) => word === f || word.startsWith(`${f}=`));
		if (flag === undefined) out.push(word);
		else if (word === flag) {
			out.push(word);
			hiding = true;
		} else out.push(`${flag}=${REDACTED}`);
	}
	return out;
}

/** Why `words` is refused for a shell character, never quoting a secret flag's value; undefined when none has one. */
function shellRefusal(words: readonly string[]): string | undefined {
	const bad = words.findIndex((w) => SHELL_META.test(w));
	if (bad < 0) return undefined;
	const shown = redactArgv(words);
	if (shown.length !== words.length || shown[bad] !== words[bad]) {
		return `refused: a ${SECRET_FLAGS.join(" / ")} value holds a shell character (set it in the host's env instead)`;
	}
	return `refused: \`${words[bad]}\` holds a shell character`;
}

const SESSION_ID = /^\d{8}-\d{6}-[0-9a-f]{6}$/;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/**
 * A character a terminal acts on, or that reorders or breaks the line it is printed in: C0, DEL, C1 (U+009B is CSI
 * where C1 is honoured), the line and paragraph separators, bidi embeddings, overrides and isolates.
 */
function isControlCode(c: number): boolean {
	return (
		c < 0x20 ||
		(c >= 0x7f && c <= 0x9f) ||
		c === 0x2028 ||
		c === 0x2029 ||
		(c >= 0x202a && c <= 0x202e) ||
		(c >= 0x2066 && c <= 0x2069)
	);
}

/** non-empty, no control or bidi-override characters ({@link isControlCode}), not starting with `-` (it would read as a flag) */
function plainText(raw: string): boolean {
	if (raw === "" || raw.startsWith("-")) return false;
	for (let i = 0; i < raw.length; i++) {
		if (isControlCode(raw.charCodeAt(i))) return false;
	}
	return true;
}

function isJson(raw: string): boolean {
	try {
		JSON.parse(raw);
		return true;
	} catch {
		return false;
	}
}

function intIn(raw: string, min: number, max: number): boolean {
	if (!/^\d{1,9}$/.test(raw)) return false;
	const n = Number(raw);
	return n >= min && n <= max;
}

type Checker<K extends ValueRule["kind"]> = (
	rule: Extract<ValueRule, { kind: K }>,
	raw: string,
	opts: CheckOptions
) => string | undefined;
const when = (test: boolean, raw: string) => (test ? raw : undefined);

/** Per value kind: the normalised value (a TTL clamped), or undefined when `raw` breaks the rule. */
const CHECKERS: { [K in ValueRule["kind"]]: Checker<K> } = {
	id: (_, raw) => when(ID_RE.test(raw), raw),
	session: (_, raw) => when(SESSION_ID.test(raw), raw),
	int: (rule, raw) => when(intIn(raw, rule.min, rule.max), raw),
	port: (_, raw) => when(intIn(raw, 1024, 65_535), raw),
	duration: (rule, raw) => {
		const d = parseDuration(raw);
		return when(d.success && d.data <= rule.maxMs, raw);
	},
	ttl: (_, raw, opts) => clampTtl(raw, opts.ttlMaxMs ?? DEFAULT_REMOTE_TTL_MAX_MS),
	enum: (rule, raw) => when(rule.values.includes(raw), raw),
	text: (rule, raw) => when(raw.length <= rule.max && plainText(raw), raw),
	filename: (_, raw) => when(raw.length <= 255 && plainText(raw) && !raw.includes("/") && !raw.startsWith("."), raw),
	json: (rule, raw) => when(raw.length <= rule.max && isJson(raw), raw),
};

/** `raw` checked against `rule`, normalised; never echoes the value on failure. */
function checkValue(rule: ValueRule, raw: string, opts: CheckOptions): string | undefined {
	const check = CHECKERS[rule.kind] as Checker<typeof rule.kind>;
	return check(rule as never, raw, opts);
}

/** The served path `words` names (longest match, up to three words), or undefined. */
function servedPath(words: readonly string[]): ServedPath | undefined {
	for (let n = Math.min(3, words.length); n >= 1; n--) {
		const head = words.slice(0, n);
		if (head.some((w) => w.startsWith("-"))) continue;
		const path = head.join(" ");
		if (served(path)) return path;
	}
	return undefined;
}

const notAllowed = (what: string) => `refused: \`${what}\` is not allowed over warden host`;

type CheckedArgs = { argv: string[]; positionals: string[]; values: Record<string, string> };

/** One flag word (and the value it takes) read from `rest[i]`: the words to run and how many were used, or why not. */
type TakenFlag = { name: string; words: string[]; used: number; value?: string };

function takeFlag(
	path: ServedPath,
	rule: CommandRule,
	rest: readonly string[],
	i: number,
	opts: CheckOptions
): Result<TakenFlag> {
	const word = rest[i] ?? "";
	const eq = word.startsWith("--") ? word.indexOf("=") : -1;
	const name = eq > 0 ? word.slice(0, eq) : word;
	const inline = eq > 0 ? word.slice(eq + 1) : undefined;
	const flag: FlagRule | undefined = name.startsWith("--") ? rule.flags[name] : undefined;
	if (flag === undefined) return err(notAllowed(`${path} ${name}`));
	if (flag.kind === "switch") {
		return inline === undefined
			? ok({ name, words: [name], used: 1 })
			: err(`refused: \`${path} ${name}\` takes no value over warden host`);
	}
	return takeValue(`${path} ${name}`, name, flag, inline, rest[i + 1], opts);
}

/** A value flag's value, inline (`--flag=v`) or the next word: checked against its rule. */
function takeValue(
	what: string,
	name: string,
	flag: Exclude<FlagRule, { kind: "switch" }>,
	inline: string | undefined,
	next: string | undefined,
	opts: CheckOptions
): Result<TakenFlag> {
	const takesNext = inline === undefined && next !== undefined && !next.startsWith("-");
	const raw = inline ?? (takesNext ? next : undefined);
	if (raw === undefined) {
		return flag.kind === "optional"
			? ok({ name, words: [name], used: 1 })
			: err(`refused: \`${what}\` needs a value over warden host`);
	}
	const value = checkValue(flag.value, raw, opts);
	if (value === undefined) return err(`refused: the \`${what}\` value is not allowed over warden host`);
	const words = flag.kind === "value" && flag.variadic === true ? [`${name}=${value}`] : [name, value];
	return ok({ name, words, used: takesNext ? 2 : 1, value });
}

/** Why `positionals` do not fit `rule`, if they don't. */
function positionalRefusal(path: ServedPath, rule: CommandRule, positionals: readonly string[], opts: CheckOptions) {
	const { min, max } = rule.positionals;
	if (positionals.length < min || positionals.length > max) {
		const want = min === max ? `${min}` : `${min} to ${max}`;
		return `refused: \`${path}\` takes ${want} argument${max === 1 ? "" : "s"} over warden host`;
	}
	if (positionals.some((p) => checkValue(rule.positionals.value, p, opts) === undefined)) {
		return `refused: an argument of \`${path}\` is not allowed over warden host`;
	}
	return undefined;
}

/** `rest` (the words after the command path) checked against `rule`: the argv to run, or why not. */
function checkArgs(
	path: ServedPath,
	rule: CommandRule,
	rest: readonly string[],
	opts: CheckOptions
): Result<CheckedArgs> {
	const argv: string[] = [];
	const values: Record<string, string> = {};
	const positionals: string[] = [];
	const seen = new Set<string>();
	for (let i = 0; i < rest.length; ) {
		const word = rest[i] ?? "";
		if (!word.startsWith("-")) {
			positionals.push(word);
			argv.push(word);
			i++;
			continue;
		}
		const taken = takeFlag(path, rule, rest, i, opts);
		if (!taken.success) return taken;
		const { name, words, used, value } = taken.data;
		if (seen.has(name)) return err(`refused: \`${path} ${name}\` is given more than once over warden host`);
		seen.add(name);
		argv.push(...words);
		if (value !== undefined) values[name] = value;
		i += used;
	}
	const bad = positionalRefusal(path, rule, positionals, opts);
	if (bad !== undefined) return err(bad);
	if (rule.json === "required" && !seen.has("--json")) {
		return err(`refused: \`${path}\` must be run with --json over warden host`);
	}
	return ok({ argv, positionals, values });
}

/**
 * The warden argv a forced-command line may run, or why not. A leading `warden` (or a path to it) is dropped; every
 * flag must be in the command's {@link SERVED_FLAGS} entry, at most once, its value meeting the entry's rule.
 */
export function checkHostCommand(line: string, opts: CheckOptions = {}): Result<HostCommand> {
	const split = shellSplit(line);
	if (!split.success) return err(`refused: ${split.error}`);
	const words = [...split.data];
	if (words[0] === "warden" || words[0]?.endsWith("/warden")) words.shift();
	const name = words[0];
	const allowedList = `allowed: ${HOST_COMMANDS.join(", ")}`;
	if (name === undefined) return err(`refused: no command (${allowedList})`);
	if (!HOST_COMMANDS.includes(name))
		return err(`refused: \`${name}\` is not allowed over warden host (${allowedList})`);
	const path = servedPath(words);
	if (path === undefined) {
		const subs = Object.keys(SERVED_FLAGS).filter((p) => p.startsWith(`${name} `));
		const asked = words
			.slice(0, 2)
			.filter((w) => !w.startsWith("-"))
			.join(" ");
		return err(`refused: \`${asked}\` is not allowed over warden host (allowed: ${subs.join(", ")})`);
	}
	const shell = shellRefusal(words);
	if (shell !== undefined) return err(shell);
	const depth = path.split(" ").length;
	const rule: CommandRule = SERVED_FLAGS[path];
	const args = checkArgs(path, rule, words.slice(depth), opts);
	if (!args.success) return args;
	const { argv, positionals, values } = args.data;
	return ok({ name, path, argv: [...words.slice(0, depth), ...argv], positionals, values });
}
