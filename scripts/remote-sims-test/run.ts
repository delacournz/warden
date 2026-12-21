/**
 * Running commands for the menu: inline in this terminal (live output, exit code reported), captured as JSON, or
 * in a fresh terminal for anything that holds (a viewer, `host attach`, `tail -f`).
 */

import * as p from "@clack/prompts";
import { shellLine, shellQuote, terminalPlan } from "./terminal";

export type Settings = {
	/** warden-api the cloud steps log in to */
	apiUrl: string;
	/** named warden account for the cloud steps (`WARDEN_ACCOUNT`) */
	account: string;
	/** the loopback "laptop" side's own warden home */
	laptopHome: string;
	/** name the loopback host is registered under */
	hostName: string;
};

export type Ctx = {
	/** this checkout's root */
	repo: string;
	/** put first on PATH so `warden` is the linked checkout (`bun run cli:link`) */
	localBin: string;
	settings: Settings;
};

export type Command = {
	argv: readonly string[];
	env?: Readonly<Record<string, string>>;
	/** defaults to the repo root */
	cwd?: string;
};

function childEnv(ctx: Ctx, extra: Readonly<Record<string, string>> = {}): Record<string, string | undefined> {
	return { ...process.env, PATH: `${ctx.localBin}:${process.env.PATH ?? ""}`, ...extra };
}

function display(command: Command): string {
	const env = Object.entries(command.env ?? {}).map(([key, value]) => `${key}=${shellQuote(value)}`);
	return [...env, ...command.argv.map(shellQuote)].join(" ");
}

/** Runs in this terminal with live output and reports the exit code; never throws on a failing command. */
export async function runInline(ctx: Ctx, label: string, command: Command): Promise<number> {
	p.log.step(`${label}\n$ ${display(command)}`);
	const proc = Bun.spawn([...command.argv], {
		cwd: command.cwd ?? ctx.repo,
		env: childEnv(ctx, command.env),
		stdio: ["inherit", "inherit", "inherit"],
	});
	const code = await proc.exited;
	if (code === 0) p.log.success(`${label}: ok`);
	else p.log.error(`${label}: exit ${code}`);
	return code;
}

export type Captured = { code: number; text: string; doc: unknown };

/** Runs with stdout captured (stderr stays live, so progress still shows) and parses stdout as JSON when it is. */
export async function runCapture(ctx: Ctx, command: Command): Promise<Captured> {
	const proc = Bun.spawn([...command.argv], {
		cwd: command.cwd ?? ctx.repo,
		env: childEnv(ctx, command.env),
		stdio: ["inherit", "pipe", "inherit"],
	});
	const [text, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
	let doc: unknown;
	try {
		doc = JSON.parse(text);
	} catch {
		doc = undefined;
	}
	return { code, text, doc };
}

async function copyToClipboard(text: string): Promise<boolean> {
	if (process.platform !== "darwin") return false;
	const proc = Bun.spawn(["pbcopy"], { stdin: "pipe", stdout: "ignore", stderr: "ignore" });
	proc.stdin.write(text);
	await proc.stdin.end();
	return (await proc.exited) === 0;
}

/** The macOS clipboard's text, or "" when there is none or no `pbpaste`. */
export async function readClipboard(): Promise<string> {
	if (process.platform !== "darwin") return "";
	const proc = Bun.spawn(["pbpaste"], { stdout: "pipe", stderr: "ignore" });
	const [text] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
	return text.trim();
}

async function printForUser(title: string, line: string): Promise<void> {
	const copied = await copyToClipboard(line);
	p.note(line, `Run in a new terminal (${title})${copied ? ": copied to the clipboard" : ""}`);
}

export type TerminalCommand = { title: string; env?: Readonly<Record<string, string>>; cwd?: string } & (
	| { argv: readonly string[] }
	| { raw: string }
);

/**
 * Opens a fresh terminal running the command: an Orca tab when inside Orca, else iTerm / Terminal.app, else the
 * line is printed (and copied) for the user to run. The new shell gets the same PATH prefix and env.
 */
export async function openTerminal(ctx: Ctx, command: TerminalCommand): Promise<void> {
	const base = { cwd: command.cwd ?? ctx.repo, pathPrefix: ctx.localBin, env: command.env ?? {} };
	const line =
		"argv" in command ? shellLine({ ...base, argv: command.argv }) : shellLine({ ...base, raw: command.raw });
	const plan = terminalPlan({
		env: process.env,
		platform: process.platform,
		cwd: ctx.repo,
		title: command.title,
		line,
	});
	if (plan.kind === "print") {
		await printForUser(command.title, line);
		return;
	}
	const proc = Bun.spawn(plan.argv, { stdout: "pipe", stderr: "pipe" });
	const [out, err, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	if (code !== 0) {
		p.log.warn(`couldn't open a ${plan.kind} terminal (exit ${code}): ${(err || out).trim().slice(0, 300)}`);
		await printForUser(command.title, line);
		return;
	}
	p.log.success(`opened a new ${plan.kind === "orca" ? "Orca tab" : "terminal"}: ${command.title}`);
	p.log.message(line);
}
