/**
 * `bun scripts/host-matrix/deadline.ts <minutes> <command…>`: run a command in its own process group and, past the
 * deadline or when it fails, kill the whole group. A CI step's `timeout-minutes` stops the step's shell only: an
 * `xcodebuild` under `warden app ensure` kept running and starved the runner for the rest of the job.
 */
export type DeadlineOutcome = { kind: "exited"; code: number } | { kind: "deadline" };

export type DeadlineOptions = { ms: number; graceMs?: number };

const CANCEL_SIGNALS = ["SIGINT", "SIGTERM"] as const;

/** Signal every process of the group `leader` started; `false` when none is left. */
function signalGroup(leader: number, signal: NodeJS.Signals | 0): boolean {
	try {
		process.kill(-leader, signal);
		return true;
	} catch {
		return false;
	}
}

async function killGroup(leader: number, graceMs: number): Promise<void> {
	if (!signalGroup(leader, "SIGTERM")) return;
	const until = Date.now() + graceMs;
	while (Date.now() < until && signalGroup(leader, 0)) await Bun.sleep(20);
	signalGroup(leader, "SIGKILL");
}

/**
 * Start `argv` as the leader of its own process group; `undefined` when it cannot start. `Bun.spawn`, not
 * `node:child_process`: under load Bun 1.4.5 sometimes never emits the `exit` event of a command that ends at once,
 * and a finished command was then reported as past its deadline.
 */
function start(argv: readonly string[]): { pid: number; exited: Promise<number> } | undefined {
	try {
		const child = Bun.spawn([...argv], { detached: true, stdio: ["inherit", "inherit", "inherit"] });
		return { pid: child.pid, exited: child.exited.then((code) => (child.signalCode === null ? code : 1)) };
	} catch {
		return undefined;
	}
}

export async function runWithDeadline(argv: readonly string[], o: DeadlineOptions): Promise<DeadlineOutcome> {
	const graceMs = o.graceMs ?? 10_000;
	const child = start(argv);
	if (child === undefined) return { kind: "exited", code: 127 };
	const leader = child.pid;
	const cancel = () => signalGroup(leader, "SIGTERM");
	for (const signal of CANCEL_SIGNALS) process.on(signal, cancel);
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<"deadline">((resolve) => {
		timer = setTimeout(() => resolve("deadline"), o.ms);
	});
	const first = await Promise.race([child.exited, deadline]);
	clearTimeout(timer);
	for (const signal of CANCEL_SIGNALS) process.off(signal, cancel);
	if (first !== 0) await killGroup(leader, graceMs);
	return first === "deadline" ? { kind: "deadline" } : { kind: "exited", code: first };
}

if (import.meta.main) {
	const [minutes, ...argv] = process.argv.slice(2);
	const ms = Number(minutes) * 60_000;
	if (!(ms > 0) || argv.length === 0) {
		console.error("usage: deadline.ts <minutes> <command…>");
		process.exit(2);
	}
	const outcome = await runWithDeadline(argv, { ms });
	if (outcome.kind === "deadline") {
		console.log(`::error title=deadline::not done after ${minutes} min, killed: ${argv.join(" ")}`);
		process.exit(124);
	}
	process.exit(outcome.code);
}
