import type { ClaimErrorKind } from "@delacour/warden-core/claim-errors";
import { bunExec, type Exec } from "@delacour/warden-core/exec";
import { createGitFactsCache, type GitFactsCache } from "@delacour/warden-core/git-facts";
import type { HostFacts } from "@delacour/warden-core/host";
import { openStore, type Store } from "@delacour/warden-core/store";
import type { UiErrorCode } from "./agent-ui/output";
import type { Fetch } from "./remote/api";
import type { CloudErrorCode } from "./remote/errors";
import { certainlyOff } from "./telemetry/opt-out";
import { createTracker, type Tracker } from "./telemetry/tracker";
import { terminalUi, type Ui } from "./ui";
import { currentBuild } from "./update/build-info";
import type { SpawnViewer } from "./viewer/launch";

/** Everything a command touches from the outside world — injectable for tests. */
export type CommandContext = {
	/** args after the subcommand name */
	argv: string[];
	env: Record<string, string | undefined>;
	cwd: string;
	/** the host platform; default `process.platform` (window commands are macOS-only; tests inject it) */
	os?: NodeJS.Platform;
	now: () => number;
	out: (line: string) => void;
	err: (line: string) => void;
	/** lazily opened, shared store */
	store: () => Store;
	exec: Exec;
	/** this command's memo of the git facts (toplevel, common dir, branch): every reader in one command shares it */
	git: GitFactsCache;
	readStdin: () => Promise<string>;
	/** colours, spinners, prompts */
	ui: Ui;
	/** RAM + cores the capacity budget is sized from; unset = read the host (`readHostFacts`) */
	hostFacts?: () => Promise<HostFacts>;
	/** where `reportError` records a failure, for the `--json` error envelope `runProgram` prints */
	failure?: FailureSink;
	/** HTTP for warden-api; unset = global fetch (tests inject a fake) */
	fetch?: Fetch;
	/** wall-clock wait (polling loops); unset = `Bun.sleep` */
	sleep?: (ms: number) => Promise<void>;
	/** text of a file, `undefined` when missing (the machine id on Linux); unset = the disk */
	readFile?: (path: string) => Promise<string | undefined>;
	/** starts the desktop viewer; unset = `Bun.spawn` (tests inject a fake) */
	spawn?: SpawnViewer;
	/** anonymous usage telemetry for this invocation; unset in tests, so nothing is ever recorded there */
	tracker?: Tracker;
};

/** A machine-readable code (and link) for a failure, carried into the `--json` error envelope. */
export type FailureDetail = { code: CloudErrorCode; billingUrl?: string };

/**
 * Collects the failures a command reports; `runProgram` keeps the first. `classify` names why a run failed for
 * telemetry (a fixed code, never the message; `error` is a caught throw, counted by its class name).
 */
export type FailureSink = {
	record: (message: string, extra?: FailureExtra) => void;
	classify?: (code: FailureCode, error?: unknown) => void;
};

/** Why a run failed: a `warden ui` code, a claim code, `negative_answer` (`ui is` false) or `tests_failed` (`e2e`). */
export type FailureCode = UiErrorCode | FailureExtra["code"] | "negative_answer" | "tests_failed";

/** What a failure adds to the `--json` envelope beyond its message: a machine code, a fix and structured details. */
export type FailureExtra =
	| { code: "ambiguous_device"; hint: string; details: Record<string, unknown> }
	| { code: "device_locked"; hint: string }
	| { code: "usage" }
	| (ClaimErrorKind & { hint: string })
	| FailureDetail;

/** Line writes to a process stream that remember backpressure, so the process can wait for them before exiting. */
export type LineWriter = {
	write: (line: string) => void;
	/** resolves once every queued write has flushed, or the reader has gone (`| head`) */
	drained: () => Promise<void>;
	/** whether writes are queued behind a slow reader */
	backlogged: () => boolean;
};

/**
 * A pipe queues writes once its 64 KB buffer is full and `process.exit` drops that queue, which cut a large
 * `--json` document off for a reader that started late. Bun reports the full buffer only through `write`'s
 * return value (`writableNeedDrain` stays false), so that is what is tracked.
 */
export function lineWriter(stream: NodeJS.WritableStream): LineWriter {
	let backlog = false;
	// listened for from the full write on: a reader may catch up before anyone calls `drained`, and `drain` comes once
	const flushed = () => {
		backlog = false;
	};
	return {
		write: (line) => {
			if (stream.write(`${line}\n`) || backlog) return;
			backlog = true;
			stream.once("drain", flushed);
		},
		backlogged: () => backlog,
		drained: () => {
			if (!backlog) return Promise.resolve();
			return new Promise((done) => {
				const events = ["drain", "error", "close"] as const;
				const finish = () => {
					for (const event of events) stream.off(event, finish);
					stream.off("drain", flushed);
					flushed();
					done();
				};
				for (const event of events) stream.once(event, finish);
			});
		},
	};
}

export const STDOUT = lineWriter(process.stdout);
export const STDERR = lineWriter(process.stderr);

export function defaultContext(argv: string[]): CommandContext {
	let store: Store | undefined;
	return {
		argv,
		env: process.env,
		cwd: process.cwd(),
		now: () => Date.now(),
		out: STDOUT.write,
		err: STDERR.write,
		store: () => {
			store ??= openStore();
			return store;
		},
		exec: bunExec,
		git: createGitFactsCache(),
		readStdin: () => Bun.stdin.text(),
		ui: terminalUi(process.env),
		tracker: createTracker({
			telemetry: async () => {
				if (certainlyOff(process.env, currentBuild().channel)) return undefined;
				return (await import("./telemetry/client")).telemetry();
			},
			stderr: STDERR.write,
		}),
	};
}
