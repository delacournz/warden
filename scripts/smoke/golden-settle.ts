#!/usr/bin/env bun
/**
 * What does a golden's settle wait buy? Builds one golden with the wait capped at `--cap` seconds, then times fresh
 * clones of it: boot, first launch of Settings, and the simulator's CPU over the next minute. A cap whose clones are as
 * quick as the 300 s default's is minutes off every cold build on a host too small to settle.
 *
 *   bun scripts/smoke/golden-settle.ts --cap <seconds> [--clones <n>] [--profile iphone-17] [--out <file.json>]
 *
 * One cap per process: caps are compared across fresh runners (.github/workflows/golden-settle.yml), never one after
 * another on a warm one. It deletes only what it made: with a golden of the profile already here it refuses, and since
 * its clones are not leased it boots them only on CI (`--clones 0` elsewhere).
 */
import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { bunExec } from "@delacour/warden-core/exec";
import {
	cloneFromGolden,
	discard,
	ensureGolden,
	type GoldenDeps,
	listGoldens,
	simCpu,
	simctl,
} from "@delacour/warden-core/golden/ios-golden";
import { processAlive } from "@delacour/warden-core/liveness";
import { openStore } from "@delacour/warden-core/store";
import { type AsyncResult, err, ok, type Result } from "@delacour/warden-types/result";

export type Args = { capSeconds: number; clones: number; profile: string; out: string | undefined };
export type CloneRun = { bootSeconds: number; launchSeconds: number; cpu: number[] };
export type SettleResult = { capSeconds: number; buildSeconds: number; settled: boolean; clones: CloneRun[] };

const CPU_SAMPLES = 6;
const CPU_INTERVAL_MS = 10_000;
const BOOT_TIMEOUT_MS = 10 * 60_000;
const LAUNCH_TIMEOUT_MS = 3 * 60_000;
const SHUTDOWN_TIMEOUT_MS = 5 * 60_000;

function wholeNumber(value: string | undefined): number | undefined {
	return value !== undefined && /^\d+$/.test(value) ? Number(value) : undefined;
}

export function parseArgs(argv: readonly string[]): Result<Args> {
	const flags = new Map<string, string>();
	for (let i = 0; i < argv.length; i += 2) {
		const [name, value] = [argv[i] ?? "", argv[i + 1]];
		if (!["--cap", "--clones", "--profile", "--out"].includes(name) || value === undefined) {
			return err(`unknown flag or missing value: ${name}`);
		}
		flags.set(name, value);
	}
	const capSeconds = wholeNumber(flags.get("--cap"));
	const clones = wholeNumber(flags.get("--clones") ?? "2");
	const profile = flags.get("--profile") ?? "iphone-17";
	if (capSeconds === undefined) return err("--cap must be a whole number of seconds");
	if (clones === undefined) return err("--clones must be a whole number");
	if (!/^[a-z0-9.-]+$/.test(profile)) return err("--profile must be a plain profile name such as iphone-17");
	return ok({ capSeconds, clones, profile, out: flags.get("--out") });
}

/** Why this machine is not one to measure on, if it is not. */
export function refusal(on: { existing: boolean; clones: number; ci: boolean }): string | undefined {
	if (on.existing) return "a golden of this profile is already on this machine: not replacing it";
	if (on.clones > 0 && !on.ci) return "clones are booted without a lease, so only on CI: pass --clones 0";
	return undefined;
}

export function mean(values: readonly number[]): number | undefined {
	return values.length === 0 ? undefined : Math.round(values.reduce((sum, v) => sum + v, 0) / values.length);
}

export function table(result: SettleResult): string {
	const { clones } = result;
	const cells = [
		result.capSeconds,
		result.buildSeconds,
		result.settled ? "yes" : "no",
		mean(clones.map((c) => c.bootSeconds)) ?? "-",
		mean(clones.map((c) => c.launchSeconds)) ?? "-",
		mean(clones.flatMap((c) => c.cpu)) ?? "-",
	];
	return [
		"| cap (s) | build (s) | settled | clone boot (s) | first launch (s) | clone CPU, first min (%) |",
		"|---|---|---|---|---|---|",
		`| ${cells.join(" | ")} |`,
	].join("\n");
}

function hostDeps(capSeconds: number): GoldenDeps {
	return {
		exec: bunExec,
		store: openStore(join(mkdtempSync(join(tmpdir(), "warden-golden-settle-")), "warden.db")),
		owner: { kind: "agent", sessionId: "golden-settle", cwd: process.cwd() },
		pid: process.pid,
		env: process.env,
		now: Date.now,
		pidAlive: processAlive,
		sleep: Bun.sleep,
		log: (line) => console.error(line),
		timing: { settleMaxMs: capSeconds * 1000 },
	};
}

/** Seconds to one decimal that `step` took. */
async function timed(step: () => AsyncResult<unknown>): AsyncResult<number> {
	const started = performance.now();
	const done = await step();
	return done.success ? ok(Math.round((performance.now() - started) / 100) / 10) : done;
}

async function measureClone(deps: GoldenDeps, udid: string): AsyncResult<CloneRun> {
	const boot = await timed(() => simctl(deps, ["bootstatus", udid, "-b"], BOOT_TIMEOUT_MS));
	if (!boot.success) return boot;
	const launch = await timed(() => simctl(deps, ["launch", udid, "com.apple.Preferences"], LAUNCH_TIMEOUT_MS));
	if (!launch.success) return launch;
	const cpu: number[] = [];
	for (let i = 0; i < CPU_SAMPLES; i++) {
		await deps.sleep(CPU_INTERVAL_MS);
		const sample = await simCpu(deps, udid);
		if (sample === undefined) return err(`${udid} stopped while measuring`);
		cpu.push(Math.round(sample));
	}
	return ok({ bootSeconds: boot.data, launchSeconds: launch.data, cpu });
}

async function measureClones(deps: GoldenDeps, args: Args): AsyncResult<CloneRun[]> {
	const runs: CloneRun[] = [];
	for (let i = 1; i <= args.clones; i++) {
		const clone = await cloneFromGolden(deps, args.profile, undefined, `warden-golden-settle-clone-${i}`);
		if (!clone.success) return clone;
		const run = await measureClone(deps, clone.data.udid);
		// fully down before the next clone boots: `discard` alone stops waiting after 60 s
		await simctl(deps, ["shutdown", clone.data.udid], SHUTDOWN_TIMEOUT_MS);
		await discard(deps, clone.data.udid);
		if (!run.success) return run;
		runs.push(run.data);
	}
	return ok(runs);
}

/** Refuses before anything is created: see `refusal`. */
async function checkMachine(deps: GoldenDeps, args: Args): AsyncResult<void> {
	const goldens = await listGoldens(deps);
	if (!goldens.success) return goldens;
	const own = `warden-golden-${args.profile}`;
	const existing = goldens.data.some(
		(sim) => sim.name.startsWith(own) && /^-[0-9a-f]{10}(-|$)/.test(sim.name.slice(own.length))
	);
	const refused = refusal({ existing, clones: args.clones, ci: process.env.GITHUB_ACTIONS === "true" });
	return refused === undefined ? ok(undefined) : err(refused);
}

async function measure(args: Args): AsyncResult<SettleResult> {
	const deps = hostDeps(args.capSeconds);
	const checked = await checkMachine(deps, args);
	if (!checked.success) return checked;
	const started = performance.now();
	const golden = await ensureGolden(deps, args.profile);
	if (!golden.success) return golden;
	const buildSeconds = Math.round((performance.now() - started) / 1000);
	const clones = await measureClones(deps, args);
	if (golden.data.built) await discard(deps, golden.data.udid);
	if (!clones.success) return clones;
	const settled = golden.data.unsettled !== true;
	return ok({ capSeconds: args.capSeconds, buildSeconds, settled, clones: clones.data });
}

async function main(): Promise<number> {
	const args = parseArgs(process.argv.slice(2));
	if (!args.success) {
		console.error(`golden-settle: ${args.error}`);
		return 1;
	}
	const result = await measure(args.data);
	if (!result.success) {
		console.error(`golden-settle: ${result.error}`);
		return 1;
	}
	const text = `${table(result.data)}\n\n${availableParallelism()} cores\n`;
	console.log(text);
	console.log(JSON.stringify(result.data));
	if (args.data.out !== undefined) writeFileSync(args.data.out, `${JSON.stringify(result.data, null, 2)}\n`);
	if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
	return 0;
}

if (import.meta.main) process.exit(await main());
