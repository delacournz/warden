import { type A11yAuditConfig, parseA11yAuditEnv } from "@delacour/warden-core/a11y/a11y.config";
import {
	type CameraSuiteFeeds,
	type ConditionsConfig,
	parseCameraFeedsEnv,
	parseConditionsEnv,
} from "@delacour/warden-core/conditions/conditions.config";
import {
	type HostRemap,
	type HostSpec,
	hostRemapSchema,
	resolveHostTargets,
} from "@delacour/warden-core/netproxy/hosts";
import type { Result } from "@delacour/warden-types/result";
import { z } from "zod";

/**
 * The env names `warden e2e` writes and the spec process reads (`apps/cli` imports these). `WARDEN_HEADLESS` and
 * `WARDEN_WORKER` are also set for the spec process but are for the spec's own tools (`process.env`): nothing here
 * reads them, so a bad value cannot fail spec-env validation.
 */
export const ENV_NAMES = {
	udid: "WARDEN_UDID",
	deviceName: "WARDEN_DEVICE_NAME",
	platform: "WARDEN_PLATFORM",
	bundleId: "WARDEN_BUNDLE_ID",
	appPath: "WARDEN_APP_PATH",
	metroUrl: "WARDEN_METRO_URL",
	launchArgs: "WARDEN_LAUNCH_ARGS",
	/** the dev client's url scheme (`exp+<slug>`): an Android launch has no args, so Metro's `--initialUrl` becomes a deep link on this scheme */
	devClientScheme: "WARDEN_DEV_CLIENT_SCHEME",
	out: "WARDEN_E2E_OUT",
	timeout: "WARDEN_E2E_TIMEOUT",
	actionTimeout: "WARDEN_E2E_ACTION_TIMEOUT",
	assertionTimeout: "WARDEN_E2E_ASSERTION_TIMEOUT",
	specsDir: "WARDEN_E2E_SPECS_DIR",
	helperDir: "WARDEN_HELPER_DIR",
	simd: "WARDEN_SIMD",
	simdSocket: "WARDEN_SIMD_SOCKET",
	/** unix socket of a physical iPhone's resident runner host (`warden __ios-runner-host`): the iOS device driver connects there instead of to `warden-simd` */
	iosRunnerSocket: "WARDEN_IOS_RUNNER_SOCKET",
	logTimestamps: "WARDEN_LOG_TIMESTAMPS",
	/** `physical` when the job's device is a real phone/tablet (set by `warden e2e` / `batch`; absent for a simulator or emulator) */
	deviceKind: "WARDEN_DEVICE_KIND",
	/**
	 * JSON argv (`{udid}` is replaced) that restarts a physical iPhone's runner host (`warden __ios-runner-restart`); the
	 * session runs it once when the runner connection is lost, and never reboots the phone
	 */
	iosRunnerRestart: "WARDEN_IOS_RUNNER_RESTART",
	/**
	 * JSON argv (`{udid}` is replaced) the session runs after it rebooted the sim following a lost HID connection;
	 * `warden` sets it for non-headless runs so the sim's viewer window comes back (packages/e2e cannot import apps/cli)
	 */
	afterReboot: "WARDEN_AFTER_REBOOT",
	/** the `warden` that started this process: the preload refuses to run when it is not this package's version */
	version: "WARDEN_VERSION",
	/** JSON argv that re-runs the `warden` that started this process (`device.perf` shells out to it) */
	bin: "WARDEN_BIN",
	/** `warden e2e --perf`: the capture flags (`all`, or a comma list like `react,js`) every attempt records */
	perf: "WARDEN_PERF",
	/** JSON of the suite's `perf.budgets`; a breach fails the test with `PERF_BUDGET` */
	perfBudgets: "WARDEN_PERF_BUDGETS",
	/** JSON of the suite's `conditions` (network / location / clock applied before each spec, the rest reported as not applied) */
	conditions: "WARDEN_CONDITIONS",
	/** the id of the lease holding `WARDEN_UDID`: conditions a spec sets are recorded on it and its shaping proxy hangs off it */
	leaseId: "WARDEN_LEASE_ID",
	/** JSON argv that runs the shaping proxy (`warden __netproxy`) when specs run from a compiled `warden`; the JSON argument is appended */
	netproxyCommand: "WARDEN_NETPROXY_COMMAND",
	/** `1` when the suite's devices are biometrics devices: the session enrolls an iOS sim again before the app is installed */
	biometrics: "WARDEN_BIOMETRICS",
	/** `1` turns the Keychain ACL shim on for the session's iOS simulator launches, `0` turns it off (a suite's explicit `keychainAcl: false`) */
	keychainAcl: "WARDEN_KEYCHAIN_ACL",
	/** JSON of the suite's `a11y` (`ignore` / `minSeverity` / `rules`): the defaults `device.a11yAudit()` and `toPassA11yAudit()` use */
	a11yAudit: "WARDEN_A11Y_AUDIT",
	/** `1`: iOS apps launch with the injected library, so hint, custom actions, reading order and announcements can be read */
	a11y: "WARDEN_A11Y",
	/** JSON of the suite's `camera` with absolute paths (`{ back?: { path, loop }, front? }`): staged and fed before the first `app.open()` */
	cameraFeeds: "WARDEN_CAMERA_FEEDS",
	/** JSON of the suite's `hosts` as written (`{port}` / `$WARDEN_PORT_<i>` unresolved): the spec side fills in the leased ports */
	hosts: "WARDEN_HOSTS",
	/** the warden host the device is on (`warden claim --host`); names it in errors */
	host: "WARDEN_HOST",
	/** JSON argv whose stdio serves the device's driver (`ssh … warden __driver-serve --lease <id>`); set with `WARDEN_HOST` */
	hostDriver: "WARDEN_HOST_DRIVER",
} as const;

export const DEFAULT_TIMEOUT_MS = 120_000;
export const DEFAULT_ACTION_TIMEOUT_MS = 30_000;
export const DEFAULT_ASSERTION_TIMEOUT_MS = 5_000;

type EnvKey = keyof typeof ENV_NAMES;

const toggle = z.enum(["1", "true", "0", "false"]).transform((v) => v === "1" || v === "true");
const millis = z
	.string()
	.regex(/^\d+$/, "must be a whole number of milliseconds")
	.transform(Number)
	.pipe(z.number().int().positive());

const launchArgs = z.string().transform((raw, ctx): string[] => {
	try {
		const parsed = z.array(z.string()).safeParse(JSON.parse(raw));
		if (parsed.success) return parsed.data;
	} catch {
		// falls through to the issue below
	}
	ctx.addIssue({ code: "custom", message: "must be a JSON array of strings" });
	return z.NEVER;
});

const conditions = z.string().transform((raw, ctx): ConditionsConfig => {
	const parsed = parseConditionsEnv(raw);
	if (parsed.success) return parsed.data;
	ctx.addIssue({ code: "custom", message: parsed.error });
	return z.NEVER;
});

const a11yAudit = z.string().transform((raw, ctx): A11yAuditConfig => {
	const parsed = parseA11yAuditEnv(raw);
	if (parsed.success) return parsed.data;
	ctx.addIssue({ code: "custom", message: parsed.error });
	return z.NEVER;
});

const cameraFeeds = z.string().transform((raw, ctx): CameraSuiteFeeds => {
	const parsed = parseCameraFeedsEnv(raw);
	if (parsed.success) return parsed.data;
	ctx.addIssue({ code: "custom", message: parsed.error });
	return z.NEVER;
});

/** `WARDEN_HOSTS`: JSON of the suite's `hosts` as written; checked here, resolved against the leased ports in `readEnv`. */
const hosts = z.string().transform((raw, ctx): Record<string, HostSpec> => {
	let json: unknown;
	try {
		json = JSON.parse(raw);
	} catch {
		ctx.addIssue({ code: "custom", message: "must be JSON" });
		return z.NEVER;
	}
	const parsed = hostRemapSchema.safeParse(json);
	if (parsed.success) return parsed.data;
	ctx.addIssue({
		code: "custom",
		message: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
	});
	return z.NEVER;
});

const REQUIRED = "required when WARDEN_UDID is set";

const schema = z.object({
	udid: z.string().min(1),
	deviceName: z.string().optional(),
	platform: z.enum(["ios", "android"]).default("ios"),
	bundleId: z.string({ error: REQUIRED }).min(1, REQUIRED),
	appPath: z.string().optional(),
	metroUrl: z.string().optional(),
	devClientScheme: z.string().min(1).optional(),
	launchArgs: launchArgs.default([]),
	out: z.string().optional(),
	timeout: millis.default(DEFAULT_TIMEOUT_MS),
	actionTimeout: millis.default(DEFAULT_ACTION_TIMEOUT_MS),
	assertionTimeout: millis.default(DEFAULT_ASSERTION_TIMEOUT_MS),
	specsDir: z.string().optional(),
	helperDir: z.string().optional(),
	simd: z.string().optional(),
	simdSocket: z.string().optional(),
	iosRunnerSocket: z.string().optional(),
	logTimestamps: toggle.default(false),
	deviceKind: z.enum(["physical"]).optional(),
	iosRunnerRestart: launchArgs.optional(),
	afterReboot: launchArgs.optional(),
	version: z.string().optional(),
	bin: z.string().optional(),
	perf: z.string().optional(),
	perfBudgets: z.string().optional(),
	conditions: conditions.optional(),
	leaseId: z.string().min(1).optional(),
	netproxyCommand: launchArgs.pipe(z.array(z.string()).min(1)).optional(),
	biometrics: toggle.optional(),
	keychainAcl: toggle.optional(),
	a11yAudit: a11yAudit.optional(),
	cameraFeeds: cameraFeeds.optional(),
	hosts: hosts.optional(),
	host: z.string().min(1).optional(),
	hostDriver: launchArgs.pipe(z.array(z.string()).min(1)).optional(),
});

export type E2eEnv = {
	udid: string;
	/** the leased device's name: pins devtools to its own Metro inspector page when several devices share one Metro */
	deviceName?: string;
	platform: "ios" | "android";
	bundleId: string;
	appPath?: string;
	metroUrl?: string;
	/** `WARDEN_DEV_CLIENT_SCHEME` */
	devClientScheme?: string;
	launchArgs: string[];
	/** where `results.jsonl` and per-attempt artifacts go (may be relative to cwd) */
	out: string;
	timeoutMs: number;
	actionTimeoutMs: number;
	assertionTimeoutMs: number;
	specsDir?: string;
	helperDir?: string;
	simd?: string;
	simdSocket?: string;
	/** `WARDEN_IOS_RUNNER_SOCKET`: the runner host's socket for a physical iPhone */
	iosRunnerSocket?: string;
	/** `WARDEN_DEVICE_KIND`: `physical` for a real phone/tablet, absent for a simulator or emulator */
	deviceKind?: "physical";
	/** `WARDEN_IOS_RUNNER_RESTART`: argv that restarts the iPhone's runner host, `{udid}` not yet replaced */
	iosRunnerRestart?: string[];
	/** warden already stamps the log lines: the spec reporter prints no clock of its own */
	logTimestamps: boolean;
	/** `WARDEN_AFTER_REBOOT`: argv run after a HID-loss reboot, `{udid}` not yet replaced (see `runAfterReboot`) */
	afterReboot?: string[];
	/** `WARDEN_VERSION`: the warden that started this run */
	wardenVersion?: string;
	/** `WARDEN_BIN`: argv of the `warden` that started this run */
	wardenBin?: string[];
	/** `WARDEN_PERF`: capture names every attempt records (`all`, `react`, `js`…) */
	perf?: string[];
	/** `WARDEN_PERF_BUDGETS`: raw JSON of the suite's budgets */
	perfBudgets?: string;
	/** `WARDEN_CONDITIONS`: what every spec starts from (`conditions/suite-conditions.ts` applies it) */
	conditions?: ConditionsConfig;
	/** `WARDEN_LEASE_ID`: the device's lease; absent under a bare `bun test`, where network shaping is unsupported */
	leaseId?: string;
	/** `WARDEN_NETPROXY_COMMAND`: argv that starts the shaping proxy; absent from source (`bun netproxy.main.ts`) */
	netproxyCommand?: string[];
	/** `WARDEN_HOST`: the warden host the device is on */
	host?: string;
	/** `WARDEN_HOST_DRIVER`: argv that serves the host device's driver on its stdio */
	hostDriver?: string[];
	/** `WARDEN_BIOMETRICS`: this is a biometrics device (profile `<p>+bio`); iOS enrollment does not survive a reboot or a spec's `unenroll` */
	biometrics?: boolean;
	/** `WARDEN_KEYCHAIN_ACL`: switch the Keychain ACL shim on (`true`) or off (`false`) before the first launch; unset leaves the lease's switch */
	keychainAcl?: boolean;
	/** `WARDEN_A11Y_AUDIT`: the suite's accessibility audit settings; absent = rules all, ignore none, minSeverity `error` */
	a11yAudit?: A11yAuditConfig;
	/** `WARDEN_CAMERA_FEEDS`: the suite's `camera` (absolute paths), applied before the first `app.open()` */
	cameraFeeds?: CameraSuiteFeeds;
	/** `WARDEN_HOSTS`: the suite's `hosts` with the leased ports filled in; the lease proxy sends each to its target, and the device is routed through it */
	hosts?: HostRemap;
};

type Parsed = z.infer<typeof schema>;

/** Drops `undefined` values so optional fields are absent rather than `undefined`. */
function defined<T extends Record<string, string | undefined>>(values: T): Partial<T> {
	return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)) as Partial<T>;
}

/** `WARDEN_BIN` is a JSON array; a bare path counts as a one-word command. */
function parseArgv(raw: string): string[] {
	try {
		const parsed = z.array(z.string()).min(1).safeParse(JSON.parse(raw));
		if (parsed.success) return parsed.data;
	} catch {
		// a plain path
	}
	return [raw];
}

function toEnv(v: Parsed, now: () => Date, hosts: HostRemap | undefined): E2eEnv {
	return {
		udid: v.udid,
		platform: v.platform,
		bundleId: v.bundleId,
		launchArgs: v.launchArgs,
		out: v.out ?? `.warden-e2e/${now().toISOString()}`,
		timeoutMs: v.timeout,
		actionTimeoutMs: v.actionTimeout,
		assertionTimeoutMs: v.assertionTimeout,
		logTimestamps: v.logTimestamps,
		...defined({
			deviceName: v.deviceName,
			appPath: v.appPath,
			metroUrl: v.metroUrl,
			devClientScheme: v.devClientScheme,
			specsDir: v.specsDir,
			helperDir: v.helperDir,
			simd: v.simd,
			simdSocket: v.simdSocket,
			iosRunnerSocket: v.iosRunnerSocket,
			wardenVersion: v.version,
			perfBudgets: v.perfBudgets,
		}),
		...(v.deviceKind === undefined ? {} : { deviceKind: v.deviceKind }),
		...(v.iosRunnerRestart === undefined ? {} : { iosRunnerRestart: v.iosRunnerRestart }),
		...(v.conditions === undefined ? {} : { conditions: v.conditions }),
		...(v.leaseId === undefined ? {} : { leaseId: v.leaseId }),
		...(v.netproxyCommand === undefined ? {} : { netproxyCommand: v.netproxyCommand }),
		...(v.host === undefined ? {} : { host: v.host }),
		...(v.hostDriver === undefined ? {} : { hostDriver: v.hostDriver }),
		...(v.biometrics === true ? { biometrics: true } : {}),
		...(v.keychainAcl === undefined ? {} : { keychainAcl: v.keychainAcl }),
		...(v.a11yAudit === undefined ? {} : { a11yAudit: v.a11yAudit }),
		...(v.cameraFeeds === undefined ? {} : { cameraFeeds: v.cameraFeeds }),
		...(hosts === undefined || Object.keys(hosts).length === 0 ? {} : { hosts }),
		...(v.afterReboot === undefined ? {} : { afterReboot: v.afterReboot }),
		...(v.bin === undefined ? {} : { wardenBin: parseArgv(v.bin) }),
		...(v.perf === undefined
			? {}
			: {
					perf: v.perf
						.split(",")
						.map((p) => p.trim())
						.filter((p) => p !== ""),
				}),
	};
}

const isEnvKey = (key: unknown): key is EnvKey => typeof key === "string" && key in ENV_NAMES;

/**
 * Reads the spec env contract. `undefined` data = not running under warden (no `WARDEN_UDID`); an
 * error lists every invalid variable by its env name. Empty values count as unset.
 */
export function readEnv(
	env: Readonly<Record<string, string | undefined>>,
	opts: { now?: () => Date } = {}
): Result<E2eEnv | undefined> {
	const udid = env[ENV_NAMES.udid];
	if (udid === undefined || udid === "") return { success: true, data: undefined };

	const raw: Record<string, string | undefined> = {};
	for (const [key, name] of Object.entries(ENV_NAMES)) {
		const value = env[name];
		raw[key] = value === undefined || value === "" ? undefined : value;
	}
	const parsed = schema.safeParse(raw);
	if (!parsed.success) {
		const lines = parsed.error.issues.map((issue) => {
			const key = issue.path[0];
			return `${isEnvKey(key) ? ENV_NAMES[key] : String(key)}: ${issue.message}`;
		});
		return { success: false, error: lines.join("\n") };
	}
	let resolved: HostRemap | undefined;
	if (parsed.data.hosts !== undefined) {
		const filled = resolveHostTargets(parsed.data.hosts, env);
		if (!filled.success) return { success: false, error: `${ENV_NAMES.hosts}: ${filled.error}` };
		resolved = filled.data;
	}
	return { success: true, data: toEnv(parsed.data, opts.now ?? (() => new Date()), resolved) };
}
