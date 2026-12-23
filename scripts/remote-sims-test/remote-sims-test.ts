#!/usr/bin/env bun
/**
 * Interactive menu for testing remote sims by hand: setup, automated checks, warden cloud (hosted Revyl devices +
 * the desktop viewer), a loopback warden host on this Mac, the stream bench and the viewer log.
 *
 *   bun run remote-sims:test
 *
 * Steps that hold a terminal (`claim --remote --view`, `view`, `host attach`, `dev --host`, `tail -f`) open in a new
 * terminal: an Orca tab inside Orca, else iTerm / Terminal.app, else the command is printed and copied.
 * `warden` is this checkout's linked CLI (`~/.local/bin` first on PATH; Setup → link).
 *
 * Env: REMOTE_SIMS_API_URL (default staging), REMOTE_SIMS_ACCOUNT (default `staging`), REMOTE_SIMS_LAPTOP_HOME
 * (default ~/.warden-laptop), REMOTE_SIMS_WIPE_SCRIPT (warden-monorepo's wipe-data.sh), REMOTE_SIMS_TERMINAL=print.
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import * as p from "@clack/prompts";
import { type Command, type Ctx, openTerminal, readClipboard, runCapture, runInline } from "./run";
import {
	claimedLeaseIds,
	type DeviceLease,
	type DeviceLeaseKind,
	deviceLeases,
	errorSummary,
	leaseLabel,
	summarizeWhoami,
} from "./warden-json";

const STAGING_API = "https://api.staging.warden.co.nz";
const LABEL_CLOUD = "remote-sims-cloud";
const LABEL_TURN = "remote-sims-turn";
const LABEL_HOST = "remote-sims-host";

const repo = resolve(import.meta.dir, "../..");
const ctx: Ctx = {
	repo,
	localBin: join(homedir(), ".local", "bin"),
	settings: {
		apiUrl: process.env.REMOTE_SIMS_API_URL ?? STAGING_API,
		account: process.env.REMOTE_SIMS_ACCOUNT ?? "staging",
		laptopHome: process.env.REMOTE_SIMS_LAPTOP_HOME ?? join(homedir(), ".warden-laptop"),
		hostName: "me",
	},
};

/** Remembered across steps in one run. */
const memo: { laptopKey?: string } = {};

const cloudEnv = (): Record<string, string> => ({ WARDEN_ACCOUNT: ctx.settings.account });
const laptopEnv = (): Record<string, string> => ({ WARDEN_HOME: ctx.settings.laptopHome });
const warden = (...args: string[]): string[] => ["warden", ...args];

/** A prompt's answer, or undefined when the user cancelled (Esc / Ctrl-C) it. */
function answer<T>(value: T): Exclude<T, symbol> | undefined {
	return isAnswer(value) ? value : undefined;
}

function isAnswer<T>(value: T): value is Exclude<T, symbol> {
	return !p.isCancel(value);
}

async function choosePlatform(): Promise<"ios" | "android" | undefined> {
	return answer(
		await p.select({
			message: "Platform",
			options: [
				{ value: "ios" as const, label: "iOS" },
				{ value: "android" as const, label: "Android" },
			],
		})
	);
}

async function listLeases(env: Record<string, string>, kinds?: readonly DeviceLeaseKind[]): Promise<DeviceLease[]> {
	const { doc } = await runCapture(ctx, { argv: warden("ls", "--json"), env });
	return deviceLeases(doc).filter((lease) => !kinds || kinds.includes(lease.kind));
}

async function pickLease(
	message: string,
	env: Record<string, string>,
	kinds?: readonly DeviceLeaseKind[]
): Promise<DeviceLease | undefined> {
	const leases = await listLeases(env, kinds);
	if (leases.length === 0) {
		p.log.warn("no matching device leases (warden ls)");
		return undefined;
	}
	return answer(
		await p.select({ message, options: leases.map((lease) => ({ value: lease, label: leaseLabel(lease) })) })
	);
}

/** Runs a `--json` command and reports its lease ids or its error; returns the ids. */
async function claimJson(label: string, command: Command): Promise<string[]> {
	p.log.step(`${label} (progress below; this can take a few minutes)`);
	const { code, doc } = await runCapture(ctx, command);
	const ids = claimedLeaseIds(doc);
	if (code === 0 && ids.length > 0) p.log.success(`${label}: lease ${ids.join(", ")}`);
	else p.log.error(`${label}: exit ${code}${errorSummary(doc) ? ` · ${errorSummary(doc)}` : ""}`);
	return ids;
}

async function runAll(steps: readonly [string, Command][]): Promise<void> {
	const failed: string[] = [];
	for (const [label, command] of steps) {
		if ((await runInline(ctx, label, command)) !== 0) failed.push(label);
	}
	if (failed.length === 0) p.log.success(`all ${steps.length} passed`);
	else p.log.error(`failed: ${failed.join(", ")}`);
}

/** warden-monorepo's wipe-data.sh: REMOTE_SIMS_WIPE_SCRIPT, else any sibling warden-monorepo checkout, else asked. */
async function findWipeScript(): Promise<string | undefined> {
	const fromEnv = process.env.REMOTE_SIMS_WIPE_SCRIPT;
	if (fromEnv && existsSync(fromEnv)) return fromEnv;
	const monorepos = resolve(repo, "../../warden-monorepo");
	if (existsSync(monorepos)) {
		for await (const match of new Bun.Glob("*/packages/db/scripts/wipe-data.sh").scan({ cwd: monorepos })) {
			return join(monorepos, match);
		}
	}
	return answer(
		await p.text({
			message: "Path to warden-monorepo's packages/db/scripts/wipe-data.sh",
			validate: (value) => (value && existsSync(value) ? undefined : "no such file"),
		})
	);
}

type Action = { label: string; hint?: string; run: () => Promise<void> };
type Section = { label: string; hint: string; actions: Action[] };

const setup: Section = {
	label: "Setup",
	hint: "install, link this checkout's warden (+ viewer), unlink",
	actions: [
		{ label: "bun install", run: async () => void (await runInline(ctx, "bun install", { argv: ["bun", "install"] })) },
		{
			label: "Link warden + desktop viewer",
			hint: "builds apps/desktop (Rust, a few minutes)",
			run: async () => void (await runInline(ctx, "cli:link:viewer", { argv: ["bun", "run", "cli:link:viewer"] })),
		},
		{
			label: "Link warden only",
			run: async () => void (await runInline(ctx, "cli:link", { argv: ["bun", "run", "cli:link"] })),
		},
		{
			label: "Which warden runs?",
			run: async () => {
				const { text } = await runCapture(ctx, { argv: ["sh", "-c", "command -v warden"] });
				const path = text.trim();
				const expected = join(ctx.localBin, "warden");
				if (path === expected) p.log.success(`warden → ${path}`);
				else p.log.warn(`warden → ${path || "not found"} (expected ${expected}: run a link step)`);
				await runInline(ctx, "warden version", { argv: warden("version") });
			},
		},
		{
			label: "Unlink (restore the previous warden)",
			run: async () => void (await runInline(ctx, "cli:unlink", { argv: ["bun", "run", "cli:unlink"] })),
		},
	],
};

const checks: Section = {
	label: "Automated checks",
	hint: "typecheck, biome, TS tests, Rust tests",
	actions: [
		{
			label: "TypeScript: typecheck + biome + all tests",
			hint: "a few minutes",
			run: () =>
				runAll([
					["typecheck", { argv: ["bun", "run", "typecheck"] }],
					["biome check", { argv: ["bun", "run", "check"] }],
					["all TS tests", { argv: ["bun", "run", "test"] }],
				]),
		},
		{
			label: "Rust: warden-rtc, warden-stream, viewer",
			run: () =>
				runAll([
					["cargo test warden-rtc", { argv: ["cargo", "test", "--manifest-path", "crates/warden-rtc/Cargo.toml"] }],
					[
						"cargo test warden-stream (publisher → test peer, 60 fps)",
						{ argv: ["cargo", "test", "--manifest-path", "crates/warden-stream/Cargo.toml"] },
					],
					["viewer TS tests", { argv: ["bun", "run", "--cwd", "apps/desktop", "test"] }],
					["viewer Rust tests", { argv: ["bun", "run", "--cwd", "apps/desktop", "test:rust"] }],
				]),
		},
	],
};

const cloud: Section = {
	label: "Cloud (hosted Revyl devices)",
	hint: "login, balance, claim, view, release, TURN",
	actions: [
		{
			label: "Wipe staging data (Postgres + Redis)",
			hint: "warden-monorepo wipe-data.sh: dry run, then asks",
			run: async () => {
				const script = await findWipeScript();
				if (!script) return;
				if ((await runInline(ctx, "wipe dry run", { argv: [script] })) !== 0) return;
				const go = answer(
					await p.confirm({ message: "Wipe ALL staging Postgres rows and Redis keys now?", initialValue: false })
				);
				if (go) await runInline(ctx, "wipe staging", { argv: [script, "--yes"] });
			},
		},
		{
			label: "Log in",
			hint: "opens the browser to approve a code",
			run: async () =>
				void (await runInline(ctx, "warden login", {
					argv: warden("login", "--account", ctx.settings.account, "--api-url", ctx.settings.apiUrl),
				})),
		},
		{
			label: "Status: whoami + billing",
			hint: "Revyl link, approval code, balance, trial",
			run: async () => {
				const { code, doc } = await runCapture(ctx, { argv: warden("whoami", "--json"), env: cloudEnv() });
				if (code === 0) p.note(summarizeWhoami(doc).join("\n"), "whoami");
				else p.log.error(`whoami: exit ${code}${errorSummary(doc) ? ` · ${errorSummary(doc)}` : ""}`);
				await runInline(ctx, "billing", { argv: warden("billing", "--limit", "5"), env: cloudEnv() });
			},
		},
		{
			label: "Top up credit",
			hint: "Stripe Checkout in the browser",
			run: async () => {
				const amount = answer(
					await p.select({
						message: "Amount (USD)",
						options: ["10", "20", "50"].map((value) => ({ value, label: `$${value}` })),
					})
				);
				if (amount) await runInline(ctx, "top up", { argv: warden("billing", "--top-up", amount), env: cloudEnv() });
			},
		},
		{
			label: "Claim a hosted device + open the viewer",
			hint: "new terminal; bills until shut down",
			run: async () => {
				const platform = await choosePlatform();
				if (!platform) return;
				await openTerminal(ctx, {
					title: `cloud ${platform} view`,
					argv: warden("claim", platform, "--remote", "--view", "--label", LABEL_CLOUD),
					env: cloudEnv(),
				});
				p.log.info(
					"In the window: tap, drag, type, home, open URL, screenshot, rotate. Close → Keep running or Shut down."
				);
			},
		},
		{
			label: "Claim a hosted device (no viewer)",
			hint: "lease stays; view it below",
			run: async () => {
				const platform = await choosePlatform();
				if (!platform) return;
				await claimJson(`claim ${platform} --remote`, {
					argv: warden("claim", platform, "--remote", "--json", "--label", LABEL_CLOUD),
					env: cloudEnv(),
				});
			},
		},
		{
			label: "View a lease",
			hint: "drive / watch in a new terminal, or detach",
			run: async () => {
				const lease = await pickLease("Lease to view", cloudEnv());
				if (!lease) return;
				const mode = answer(
					await p.select({
						message: "Mode",
						options: [
							{ value: "drive" as const, label: "Drive", hint: "new terminal" },
							{ value: "watch" as const, label: "Watch only (--watch)", hint: "new terminal" },
							{ value: "detach" as const, label: "Detach (--detach)", hint: "hosted only; returns at once" },
						],
					})
				);
				if (!mode) return;
				if (mode === "detach") {
					await runInline(ctx, "view --detach", { argv: warden("view", lease.id, "--detach"), env: cloudEnv() });
					return;
				}
				await openTerminal(ctx, {
					title: `view ${lease.id}`,
					argv: warden("view", lease.id, ...(mode === "watch" ? ["--watch"] : [])),
					env: cloudEnv(),
				});
			},
		},
		{
			label: "List leases",
			run: async () => void (await runInline(ctx, "warden ls", { argv: warden("ls"), env: cloudEnv() })),
		},
		{
			label: "Heartbeat a lease",
			run: async () => {
				const lease = await pickLease("Lease to heartbeat", cloudEnv());
				if (lease) await runInline(ctx, "heartbeat", { argv: warden("heartbeat", lease.id), env: cloudEnv() });
			},
		},
		{
			label: "Release leases",
			hint: "stops hosted devices",
			run: async () => {
				const leases = await listLeases(cloudEnv());
				if (leases.length === 0) {
					p.log.warn("no device leases (warden ls)");
					return;
				}
				const picked = answer(
					await p.multiselect({
						message: "Leases to release",
						options: leases.map((lease) => ({ value: lease.id, label: leaseLabel(lease) })),
						required: false,
					})
				);
				if (picked && picked.length > 0)
					await runInline(ctx, "release", { argv: warden("release", ...picked), env: cloudEnv() });
			},
		},
		{
			label: "Cloud TURN on a local sim",
			hint: "claims a local sim, views it in a new terminal with --ice",
			run: async () => {
				const ice = answer(
					await p.select({
						message: "ICE mode",
						options: [
							{ value: "turn" as const, label: "turn", hint: "relay only: status shows TURN" },
							{ value: "auto" as const, label: "auto", hint: "direct, warden cloud TURN as fallback" },
						],
					})
				);
				if (!ice) return;
				const existing = await listLeases(cloudEnv(), ["device"]);
				const reuse = existing.find((lease) => lease.label === LABEL_TURN && lease.state === "alive");
				const id =
					reuse?.id ??
					(
						await claimJson("claim ios (local)", {
							argv: warden("claim", "ios", "--json", "--label", LABEL_TURN),
							env: cloudEnv(),
						})
					)[0];
				if (!id) return;
				await openTerminal(ctx, {
					title: `view ${id} --ice ${ice}`,
					argv: warden("view", id, "--keep", "--ice", ice),
					env: cloudEnv(),
				});
				p.log.info(
					`Hover the titlebar status: ${ice === "turn" ? "expect TURN" : "expect lan/srflx, not TURN"}. Release via Release leases.`
				);
			},
		},
	],
};

async function laptopKey(): Promise<string | undefined> {
	if (memo.laptopKey) return memo.laptopKey;
	const { text } = await runCapture(ctx, { argv: warden("host", "key"), env: laptopEnv() });
	const key = text.trim().split("\n").at(-1)?.trim();
	if (!key?.startsWith("ssh-ed25519")) {
		p.log.error(`couldn't read the laptop key (got: ${key || "nothing"})`);
		return undefined;
	}
	memo.laptopKey = key;
	p.log.success(`laptop key: ${key.slice(0, 40)}…`);
	return key;
}

const hosts: Section = {
	label: "Hosts (loopback on this Mac)",
	hint: "this Mac is both laptop (own WARDEN_HOME) and host",
	actions: [
		{
			label: "1. Start the host side",
			hint: "new terminal: warden host attach (holds ≤2 h)",
			run: async () => {
				const key = await laptopKey();
				if (!key) return;
				await openTerminal(ctx, {
					title: "host attach",
					argv: warden("host", "attach", "--grant", key, "--as", ctx.settings.hostName, "--for", "2h"),
				});
				p.log.info(
					`It prints 'warden host add ${ctx.settings.hostName} --ssh … --granted …'. Copy that line, then run step 2.`
				);
			},
		},
		{
			label: "2. Register the host on the laptop",
			hint: "uses the copied 'warden host add …' line",
			run: async () => {
				const clipboard = await readClipboard();
				let line = clipboard.startsWith("warden host add ") ? clipboard : undefined;
				if (line) p.log.info(`from clipboard: ${line.slice(0, 80)}…`);
				else
					line = answer(
						await p.text({
							message: "Paste the 'warden host add …' line",
							validate: (value) =>
								value?.startsWith("warden host add ") ? undefined : "must start with 'warden host add '",
						})
					);
				if (!line) return;
				await runCapture(ctx, { argv: warden("host", "rm", ctx.settings.hostName), env: laptopEnv() });
				await runInline(ctx, "register host", { argv: ["bash", "-c", line], env: laptopEnv() });
			},
		},
		{
			label: "3. Doctor + claim a sim on the host",
			run: () =>
				runAll([
					["host doctor", { argv: warden("host", "doctor", ctx.settings.hostName), env: laptopEnv() }],
					[
						`claim ios --host ${ctx.settings.hostName}`,
						{
							argv: warden("claim", "ios", "--host", ctx.settings.hostName, "--label", LABEL_HOST, "--ttl", "30m"),
							env: laptopEnv(),
						},
					],
					["list host leases", { argv: warden("ls", "--hosts"), env: laptopEnv() }],
				]),
		},
		{
			label: "4. Drive it with warden ui",
			hint: "open Settings, snapshot",
			run: () =>
				runAll([
					["open Settings", { argv: warden("ui", "open", "com.apple.Preferences"), env: laptopEnv() }],
					["snapshot (interactive)", { argv: warden("ui", "snapshot", "-i"), env: laptopEnv() }],
				]),
		},
		{
			label: "5. View it live",
			hint: "new terminal: warden view",
			run: async () => {
				const lease = await pickLease("Host lease to view", laptopEnv(), ["host-device"]);
				if (lease)
					await openTerminal(ctx, { title: `host view ${lease.id}`, argv: warden("view", lease.id), env: laptopEnv() });
			},
		},
		{
			label: "6. Dev client on the host (optional)",
			hint: "new terminal: warden dev ios --host (first build 10+ min)",
			run: () =>
				openTerminal(ctx, {
					title: "dev --host",
					cwd: join(repo, "apps", "example"),
					argv: warden("dev", "ios", "--host", ctx.settings.hostName),
					env: laptopEnv(),
				}),
		},
		{
			label: "7. Release host leases",
			hint: "then Ctrl-C the host attach terminal",
			run: async () =>
				void (await runInline(ctx, "release host leases", {
					argv: warden("release", "--mine", "--label", LABEL_HOST),
					env: laptopEnv(),
				})),
		},
		{
			label: "8. Remove the host record",
			run: async () =>
				void (await runInline(ctx, `host rm ${ctx.settings.hostName}`, {
					argv: warden("host", "rm", ctx.settings.hostName),
					env: laptopEnv(),
				})),
		},
	],
};

const streams: Section = {
	label: "Streams + logs",
	hint: "WebRTC publisher bench, viewer log",
	actions: [
		{
			label: "Live bench of the stream publisher",
			hint: "fixture, 10 s: connect time, fps, latency",
			run: async () =>
				void (await runInline(ctx, "live bench", {
					argv: [
						"cargo",
						"run",
						"--release",
						"--manifest-path",
						"crates/warden-stream/Cargo.toml",
						"--example",
						"live",
						"--",
						"--au-file",
						join(repo, "crates/warden-stream/tests/fixtures/fixture.h264"),
						"--loop",
						"--seconds",
						"10",
					],
				})),
		},
		{
			label: "Tail the viewer log",
			hint: "new terminal",
			run: () => openTerminal(ctx, { title: "viewer log", raw: 'tail -n 50 -F "$TMPDIR"/warden-viewer/*.log' }),
		},
	],
};

async function editSettings(): Promise<void> {
	const s = ctx.settings;
	const apiUrl = answer(await p.text({ message: "warden-api URL", initialValue: s.apiUrl }));
	if (apiUrl === undefined) return;
	const account = answer(await p.text({ message: "warden account (WARDEN_ACCOUNT)", initialValue: s.account }));
	if (account === undefined) return;
	const laptopHome = answer(await p.text({ message: "Loopback laptop WARDEN_HOME", initialValue: s.laptopHome }));
	if (laptopHome === undefined) return;
	ctx.settings = { ...s, apiUrl: apiUrl.trim(), account: account.trim(), laptopHome: laptopHome.trim() };
}

function settingsLine(): string {
	const s = ctx.settings;
	return `api ${s.apiUrl} · account ${s.account} · laptop home ${s.laptopHome}`;
}

const SECTIONS: readonly Section[] = [setup, checks, cloud, hosts, streams];

async function sectionLoop(section: Section): Promise<void> {
	for (;;) {
		const action = answer(
			await p.select({
				message: section.label,
				options: [
					...section.actions.map((a) => ({ value: a, label: a.label, ...(a.hint ? { hint: a.hint } : {}) })),
					{ value: undefined, label: "← Back" },
				],
			})
		);
		if (!action) return;
		try {
			await action.run();
		} catch (error) {
			p.log.error(`${action.label} failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
}

async function main(): Promise<void> {
	p.intro("warden remote sims: test it by hand");
	for (;;) {
		p.log.message(settingsLine());
		const choice = answer(
			await p.select({
				message: "What do you want to test?",
				options: [
					...SECTIONS.map((section) => ({
						value: section as Section | "settings",
						label: section.label,
						hint: section.hint,
					})),
					{ value: "settings" as const, label: "Settings", hint: "api URL, account, laptop home" },
					{ value: undefined, label: "Quit" },
				],
			})
		);
		if (!choice) break;
		if (choice === "settings") await editSettings();
		else await sectionLoop(choice);
	}
	p.outro("Done. Back to your normal warden: Setup → Unlink (bun run cli:unlink).");
}

await main();
