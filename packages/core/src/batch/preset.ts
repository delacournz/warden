import { isAbsolute, resolve } from "node:path";
import { ok, type Result } from "@delacour/warden-types/result";
import { appSwitches, type InstallMode } from "../builds/app-option.schema";
import { findWardenConfig } from "../builds/config";
import type { BuildKind } from "../builds/kinds";
import type { Platform } from "../types";
import type { BatchPresetConfig } from "./preset.schema";

/** Where a batch's jobs come from. */
export type BatchJobsSource =
	| { kind: "list"; jobs: string[] }
	| { kind: "stdin" }
	| { kind: "file"; path: string }
	/** `sh -c` in the batch cwd; stdout lines are the jobs, nonzero exit is an error */
	| { kind: "command"; command: string };

/** A `batches.<name>` preset with its paths resolved against `cwd` and the label defaulted. */
export type BatchPreset = {
	name: string;
	/** serve / jobs / `jobsFrom.command` run here: the project root, else the config file's dir */
	cwd: string;
	/** root of `project` (for `app`) */
	projectRoot?: string;
	platform: Platform;
	count?: number;
	max?: number;
	profile?: string;
	runtime?: string;
	label: string;
	ttl?: string;
	wait?: string;
	ports?: string[];
	app?: boolean;
	/** `app: { installMode }`: reset the installed app (`clean`: fresh data, `reinstall`: uninstall + install) */
	installMode?: InstallMode;
	/** `app: { installMode, resetKeychain: true }`: also reset the iOS sim keychain */
	resetKeychain?: true;
	/** `app: { variant }`: install that project variant's build */
	variant?: string;
	/** `app: { kind }`: read by `batch --host`, which must know a dev build is asked for */
	kind?: BuildKind;
	retry?: number;
	passes?: number;
	env?: Record<string, string>;
	serve?: string;
	/** `file:` paths made absolute */
	serveReady?: string;
	serveTimeout?: string;
	jobs?: BatchJobsSource;
	record?: string;
	logs?: string;
	/** the preset's `headless`, else the top-level one (undefined: neither sets it) */
	headless?: boolean;
	/** the preset's `slim`, else the top-level one (undefined: neither sets it) */
	slim?: NonNullable<BatchPresetConfig["slim"]>;
	/** the preset's `biometrics`, else the top-level one (undefined: neither sets it) */
	biometrics?: boolean;
	/** the preset's `keychainAcl`, else the top-level one (undefined: neither sets it) */
	keychainAcl?: boolean;
	/** the preset's `reclaim`, else the top-level one (undefined: neither sets it) */
	reclaim?: BatchPresetConfig["reclaim"];
	cmd: string[];
};

const absolute = (cwd: string, path: string) => (isAbsolute(path) ? path : resolve(cwd, path));

function jobsSource(preset: BatchPresetConfig, cwd: string): BatchJobsSource | undefined {
	if (preset.jobs) return { kind: "list", jobs: preset.jobs };
	const from = preset.jobsFrom;
	if (from === undefined) return undefined;
	if (typeof from !== "string") return { kind: "command", command: from.command };
	return from === "-" ? { kind: "stdin" } : { kind: "file", path: absolute(cwd, from) };
}

/** `file:` probes made absolute against `cwd`; other probes unchanged. */
export function readySpec(value: string, cwd: string): string {
	return value.startsWith("file:") ? `file:${absolute(cwd, value.slice("file:".length))}` : value;
}

function resolvePreset(
	name: string,
	preset: BatchPresetConfig,
	cwd: string,
	projectRoot?: string,
	defaultHeadless?: boolean,
	defaultSlim?: BatchPresetConfig["slim"],
	defaultBiometrics?: boolean,
	defaultReclaim?: BatchPresetConfig["reclaim"],
	defaultKeychainAcl?: boolean
): BatchPreset {
	const {
		project: _project,
		jobs: _jobs,
		jobsFrom: _jobsFrom,
		app: appOption,
		serveReady,
		record,
		logs,
		label,
		...rest
	} = preset;
	const { app, installMode, resetKeychain, variant, kind } = appSwitches(appOption);
	const jobs = jobsSource(preset, cwd);
	return {
		...rest,
		name,
		cwd,
		label: label ?? name,
		...(appOption !== undefined ? { app } : {}),
		...(installMode !== undefined ? { installMode } : {}),
		...(resetKeychain ? { resetKeychain } : {}),
		...(variant !== undefined ? { variant } : {}),
		...(kind !== undefined ? { kind } : {}),
		...(projectRoot !== undefined ? { projectRoot } : {}),
		...pathFields({ serveReady, record, logs }, cwd),
		...(jobs ? { jobs } : {}),
		...defaultedFields(preset, {
			headless: defaultHeadless,
			slim: defaultSlim,
			biometrics: defaultBiometrics,
			reclaim: defaultReclaim,
			keychainAcl: defaultKeychainAcl,
		}),
	};
}

/** serveReady / record / logs, resolved against `cwd` when set. */
function pathFields(
	input: { serveReady?: string; record?: string; logs?: string },
	cwd: string
): Pick<BatchPreset, "serveReady" | "record" | "logs"> {
	const { serveReady, record, logs } = input;
	return {
		...(serveReady !== undefined ? { serveReady: readySpec(serveReady, cwd) } : {}),
		...(record !== undefined ? { record: absolute(cwd, record) } : {}),
		...(logs !== undefined ? { logs: absolute(cwd, logs) } : {}),
	};
}

/** headless / slim / biometrics / reclaim / keychainAcl: the preset's own value, else the default; omitted when both unset. */
function defaultedFields(
	preset: BatchPresetConfig,
	defaults: {
		headless?: boolean;
		slim?: BatchPresetConfig["slim"];
		biometrics?: boolean;
		reclaim?: BatchPresetConfig["reclaim"];
		keychainAcl?: boolean;
	}
): Pick<BatchPreset, "headless" | "slim" | "biometrics" | "reclaim" | "keychainAcl"> {
	const headless = preset.headless ?? defaults.headless;
	const slim = preset.slim ?? defaults.slim;
	const biometrics = preset.biometrics ?? defaults.biometrics;
	const reclaim = preset.reclaim ?? defaults.reclaim;
	const keychainAcl = preset.keychainAcl ?? defaults.keychainAcl;
	return {
		...(headless !== undefined ? { headless } : {}),
		...(slim !== undefined ? { slim } : {}),
		...(biometrics !== undefined ? { biometrics } : {}),
		...(reclaim !== undefined ? { reclaim } : {}),
		...(keychainAcl !== undefined ? { keychainAcl } : {}),
	};
}

export type FindBatchPresetInput = {
	/** the invoking cwd */
	start: string;
	/** stop walking up here (git toplevel); default filesystem root */
	stopAt?: string;
	name: string;
};

/**
 * Look `name` up in the nearest warden config (walking up from `start`). `preset` is
 * undefined when there is no config or no such preset; `names` lists the presets that exist.
 */
export function findBatchPreset(input: FindBatchPresetInput): Result<{ preset?: BatchPreset; names: string[] }> {
	const found = findWardenConfig(input.start, input.stopAt);
	if (!found.success) return found;
	if (!found.data) return ok({ names: [] });
	const { dir, config } = found.data;
	const batches = config.batches ?? {};
	const names = Object.keys(batches).sort();
	const preset = batches[input.name];
	if (!preset) return ok({ names });
	const project = config.projects?.find((p) => p.name === preset.project);
	const projectRoot = project ? resolve(dir, project.root) : undefined;
	return ok({
		names,
		preset: resolvePreset(
			input.name,
			preset,
			projectRoot ?? dir,
			projectRoot,
			config.headless,
			config.slim,
			config.biometrics,
			config.reclaim,
			config.keychainAcl
		),
	});
}
