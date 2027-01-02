import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Option } from "@commander-js/extra-typings";
import { formatDuration } from "@delacour/warden-core/duration";
import {
	deleteHost,
	getHost,
	type HostRecord,
	listGrants,
	listHosts,
	putHost,
} from "@delacour/warden-core/hosts/registry";
import { wardenHome } from "@delacour/warden-core/store";
import { err, ok, type Result } from "@delacour/warden-types/result";
import { defineCommand } from "../command";
import type { CommandContext } from "../context";
import { sanitizeLine } from "../dev-tui/ansi";
import { emitDoctor, hostRow, whileChecking } from "../doctor-report";
import type { AttachFlags } from "../hosts/attach-run";
import type { BootstrapDeps } from "../hosts/bootstrap";
import { AUTO_HOST, CLOUD_HOST, type RelayPin } from "../hosts/cloud";
import { directTarget } from "../hosts/direct-dial";
import { dropTicket, lastDirectUrl } from "../hosts/direct-tickets";
import { type HostCheck, warning as hostWarning } from "../hosts/doctor-check";
import type { EnrollFlags, ServiceAction } from "../hosts/enroll";
import type { FetchSpawn } from "../hosts/evidence";
import { grantKey, revokeKey } from "../hosts/grant";
import { saveHostEnv } from "../hosts/host-env";
import type { PassthroughSpawn } from "../hosts/passthrough";
import {
	hostVersion,
	lastLines,
	lookupHost,
	parseJsonOutput,
	remoteFailure,
	reportHostFailure,
	resolveHost,
	runOnHost,
	wardenArgv,
	wardenJson,
} from "../hosts/remote";
import type { LocalDoctorDeps } from "../hosts/service-doctor";
import { ensureLaptopKey, laptopKeyPath, setupHost, type UploadFile } from "../hosts/setup";
import { formatSshTarget, hostKnownHosts, parseSshTarget } from "../hosts/ssh";
import { tailnetPath } from "../hosts/tailscale";
import { emit, note, reportError, success, table, warn } from "../output";
import { reportClaimFailure } from "../physical-lock";
import type { RelayHost } from "../remote/api.types";
import type { AuthPin } from "../remote/context";
import { currentBuild } from "../update/build-info";
import { SSHD_STREAM_FORWARD } from "./doctor-sshd";

/** What `warden host` reaches the outside world through beyond the context; tests inject the upload. */
export type HostDeps = {
	upload?: UploadFile;
	passthrough?: PassthroughSpawn;
	fetch?: FetchSpawn;
	/** `host enroll` / `unenroll` / `service` / local `doctor`: hidden prompt, uid, the argv the background service runs */
	enroll?: LocalDoctorDeps;
	bootstrap?: BootstrapDeps;
};

const SCOPE = "host";
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

type AddOpts = {
	ssh?: string;
	identity?: string;
	proxyCommand?: string;
	jump?: string;
	hostKey?: string;
	/** the host already grants this laptop's key (`warden host attach --grant`): use it, no setup */
	granted?: true;
	/** reach the runner through the relay (its background service, or a hosted Mac), not ssh */
	cloud?: true;
	hostId?: string;
	json?: true;
};

const SSH_ONLY: ReadonlyArray<[keyof AddOpts, string]> = [
	["ssh", "--ssh"],
	["identity", "--identity"],
	["proxyCommand", "--proxy-command"],
	["jump", "--jump"],
	["hostKey", "--host-key"],
	["granted", "--granted"],
];

/** `host add --cloud`: find the host on warden-api, record the relay and the session that dials it, say hello. */
async function addCloud(ctx: CommandContext, name: string, opts: AddOpts): Promise<number> {
	const clash = SSH_ONLY.filter(([k]) => opts[k] !== undefined).map(([, flag]) => flag);
	if (clash.length > 0) return fail(ctx, `--cloud goes through the relay, not ssh: drop ${clash.join(", ")}`);
	if (!NAME.test(name)) return fail(ctx, `bad host name ${name}: letters, digits, . _ -`);
	const [{ authedApi, pinOf }, { cloudRecord, pickRelayHost }] = await Promise.all([
		import("../remote/session"),
		import("../hosts/cloud"),
	]);
	const authed = authedApi(ctx);
	if (!authed.success) return fail(ctx, authed.error);
	const listed = await authed.data.api.listHosts();
	if (!listed.success) return fail(ctx, `warden-api: ${listed.error.message}`);
	const picked = pickRelayHost(listed.data, name, opts.hostId);
	if (!picked.success) return fail(ctx, picked.error);
	const record = cloudRecord(name, picked.data, relayPin(authed.data.apiUrl, pinOf(authed.data)), ctx.now());
	const version = picked.data.status === "online" ? await hostVersion(ctx, record, { allowSkew: true }) : undefined;
	if (version !== undefined && !version.success && /HOST_AUTH/.test(version.error)) {
		return reportHostFailure(ctx, SCOPE, version.error);
	}
	const recorded: HostRecord = { ...record, ...(version?.success ? { version: version.data } : {}) };
	putHost(ctx.store(), recorded);
	const warden = version?.success ? version.data : undefined;
	if (opts.json) emit(ctx, true, { host: recorded, warden: warden ?? null }, "");
	else success(ctx, cloudAddedText(name, picked.data.id, warden));
	return 0;
}

function relayPin(apiUrl: string, pin: AuthPin): RelayPin {
	return {
		apiUrl,
		...(pin.account !== undefined ? { account: pin.account } : {}),
		...(pin.organizationId !== undefined ? { organization: pin.organizationId } : {}),
	};
}

function cloudAddedText(name: string, hostId: string, warden: string | undefined): string {
	return warden !== undefined
		? `added ${name} (relay ${hostId}, warden ${warden}); next: warden host doctor ${name}`
		: `added ${name} (relay ${hostId}); it is offline: start its background service on that Mac (warden host service start)`;
}

/** A local host, else the organization's runner of that name (recorded on first use; `hosts/remote.ts` `resolveHost`). */
async function resolveHostRecord(ctx: CommandContext, name: string): Promise<Result<HostRecord>> {
	const resolved = await resolveHost(ctx, name);
	return resolved.success ? ok(resolved.data.host) : resolved;
}

function fail(ctx: CommandContext, message: string): number {
	reportError(ctx, SCOPE, message);
	return 1;
}

/** The record `add` makes from its flags, or why the flags are wrong. */
function hostFromFlags(ctx: CommandContext, name: string, opts: AddOpts): Result<HostRecord> {
	if (!NAME.test(name)) return err(`bad host name ${name}: letters, digits, . _ -`);
	if (opts.ssh === undefined) return err("--ssh user@host[:port] is required");
	const target = parseSshTarget(opts.ssh);
	if (!target.success) return target;
	const laptopKey = laptopKeyPath(wardenHome(ctx.env));
	if (opts.granted && opts.identity === undefined && !existsSync(laptopKey)) {
		return err("--granted: this laptop has no warden key yet (warden host key makes one; grant it on the host)");
	}
	const identity = opts.identity ?? (opts.granted ? laptopKey : undefined);
	return ok({
		name,
		ssh: target.data,
		...(identity !== undefined ? { identity } : {}),
		...(opts.proxyCommand !== undefined ? { proxyCommand: opts.proxyCommand } : {}),
		...(opts.jump !== undefined ? { jump: opts.jump } : {}),
		...(opts.hostKey !== undefined ? { hostKey: opts.hostKey.trim() } : {}),
		addedAt: ctx.now(),
	});
}

/** Start the host's known_hosts afresh: the pinned key when one was given, else empty (trusted on first contact). */
function pinHostKey(ctx: CommandContext, host: HostRecord): string {
	const knownHosts = hostKnownHosts(wardenHome(ctx.env), host.name);
	mkdirSync(dirname(knownHosts), { recursive: true, mode: 0o700 });
	rmSync(knownHosts, { force: true });
	if (host.hostKey !== undefined) {
		const { hostname, port } = host.ssh;
		const label = port !== undefined ? `[${hostname}]:${port}` : hostname;
		writeFileSync(knownHosts, `${label} ${host.hostKey}\n`, { mode: 0o600 });
	}
	return knownHosts;
}

function addedText(name: string, host: HostRecord, version: Result<string>, granted: boolean): string {
	const at = formatSshTarget(host.ssh);
	if (!version.success) return `added ${name} (${at}); warden is not set up there yet: warden host setup ${name}`;
	const next = granted ? `warden host doctor ${name}` : `warden host setup ${name}`;
	return `added ${name} (${at}, warden ${version.data}); next: ${next}`;
}

/** Record a host and make first contact (pins its host key; reads its warden version when one is installed). */
async function add(ctx: CommandContext, name: string, opts: AddOpts): Promise<number> {
	if (name === CLOUD_HOST) {
		return fail(ctx, `${CLOUD_HOST} is reserved: claim ios --host ${CLOUD_HOST} claims on a Warden Mac`);
	}
	if (name === AUTO_HOST) {
		return fail(ctx, `${AUTO_HOST} is reserved: claim --host ${AUTO_HOST} picks one of your organization's runners`);
	}
	if (opts.cloud) return addCloud(ctx, name, opts);
	if (opts.hostId !== undefined) return fail(ctx, "--host-id goes with --cloud");
	const host = hostFromFlags(ctx, name, opts);
	if (!host.success) {
		reportError(ctx, SCOPE, host.error);
		return 1;
	}
	const knownHosts = pinHostKey(ctx, host.data);
	const version = await hostVersion(ctx, host.data, { trustNew: host.data.hostKey === undefined, allowSkew: true });
	if (!version.success && /HOST_(AUTH|UNREACHABLE)/.test(version.error)) {
		rmSync(knownHosts, { force: true });
		return reportClaimFailure(ctx, SCOPE, version.error);
	}
	const recorded: HostRecord = { ...host.data, ...(version.success ? { version: version.data } : {}) };
	putHost(ctx.store(), recorded);
	if (opts.json) emit(ctx, true, { host: recorded, warden: version.success ? version.data : null }, "");
	else success(ctx, addedText(name, recorded, version, opts.granted === true));
	return 0;
}

/** How a runner is reached, as `host ls` says it. */
const viaOf = (network: "tailnet" | undefined): string => (network === "tailnet" ? "tailscale" : "relayed");

function hostRows(hosts: readonly HostRecord[]): string[][] {
	return hosts.map((h) => [
		h.name,
		h.relay !== undefined ? viaOf(h.relay.network) : formatSshTarget(h.ssh),
		h.version ?? "-",
		h.wardenPath !== undefined ? "yes" : "no",
		[h.jump !== undefined ? `jump ${h.jump}` : "", h.proxyCommand !== undefined ? "proxy" : ""]
			.filter(Boolean)
			.join(", ") || "-",
	]);
}

/**
 * A runner in `host ls --json`: no address, no credential; `local` = the local host record that dials it. `relayed`
 * false = over Tailscale only.
 */
type RunnerRow = {
	id: string;
	name: string;
	status: string;
	relayed: boolean;
	version: string | null;
	local?: string;
	/** the two below: Warden Macs only */
	state?: string;
	/** when a Mac that is stopping ends at the latest (epoch ms) */
	endsAt?: number;
};

function macColumns(r: RelayHost): Pick<RunnerRow, "state" | "endsAt"> {
	if (r.provider !== "managed") return {};
	return { state: r.managed?.state ?? "unknown", ...(r.expiresAt !== undefined ? { endsAt: r.expiresAt } : {}) };
}

/** The organization's runners as a table; the last two columns only when one of them is a Warden Mac. */
function runnerTable(ctx: CommandContext, runners: readonly RunnerRow[]): string {
	const macs = runners.some((r) => r.state !== undefined);
	const left = (at: number | undefined) => (at === undefined ? "-" : formatDuration(Math.max(0, at - ctx.now())));
	return table(
		ctx,
		["RUNNER", "VIA", "STATUS", "WARDEN", "HERE AS", ...(macs ? ["MAC", "ENDS IN"] : [])],
		runners.map((r) => [
			r.name,
			viaOf(r.relayed ? undefined : "tailnet"),
			r.status,
			r.version ?? "-",
			r.local ?? "-",
			...(macs ? [r.state ?? "-", left(r.endsAt)] : []),
		])
	);
}

const RUNNERS_TIMEOUT_MS = 5000;

/** The organization's runners for `host ls`, or why they are not shown. Never fails `ls`. */
async function orgRunners(
	ctx: CommandContext,
	hosts: readonly HostRecord[]
): Promise<{ runners: RunnerRow[]; signedIn: boolean; unavailable?: string }> {
	const { authedApi } = await import("../remote/session");
	const authed = authedApi(ctx);
	if (!authed.success)
		return { runners: [], signedIn: false, unavailable: `your organization's runners: ${authed.error}` };
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<"timeout">((resolve) => {
		timer = setTimeout(() => resolve("timeout"), RUNNERS_TIMEOUT_MS);
	});
	const listed = await Promise.race([authed.data.api.listHosts(), timeout]);
	clearTimeout(timer);
	const failed = (why: string) => ({ runners: [], signedIn: true, unavailable: `your organization's runners: ${why}` });
	if (listed === "timeout") return failed("the API did not answer");
	if (!listed.success) return failed(listed.error.message);
	const runners = listed.data.map((r): RunnerRow => {
		const local = hosts.find((h) => h.relay?.hostId === r.id)?.name;
		return {
			id: r.id,
			name: r.name,
			status: r.status,
			relayed: r.network !== "tailnet",
			version: r.version ?? null,
			...(local !== undefined ? { local } : {}),
			...macColumns(r),
		};
	});
	return { runners, signedIn: true };
}

/** Local hosts (ssh and relayed), then the organization's runners the signed-in member may use, with their status. */
async function ls(ctx: CommandContext, opts: { json?: true }): Promise<number> {
	const hosts = listHosts(ctx.store());
	const { runners, signedIn, unavailable } = await orgRunners(ctx, hosts);
	const local =
		hosts.length === 0
			? "no hosts (warden host add <name> --ssh user@host)"
			: table(ctx, ["NAME", "SSH", "WARDEN", "SET UP", "VIA"], hostRows(hosts));
	const org = runners.length === 0 ? "" : `\n${runnerTable(ctx, runners)}`;
	// a signed-in member (WARDEN_TOKEN or warden login) is told why the runners are missing; logged out, ls stays local
	if (unavailable !== undefined && !opts.json && signedIn) note(ctx, unavailable);
	emit(
		ctx,
		opts.json === true,
		{ hosts, runners, ...(unavailable !== undefined ? { runnersUnavailable: unavailable } : {}) },
		`${local}${org}`,
		{ scope: SCOPE, detail: `${hosts.length} host(s), ${runners.length} runner(s)` }
	);
	return 0;
}

function rm(ctx: CommandContext, name: string, opts: { json?: true }): number {
	const held = ctx
		.store()
		.listLeases()
		.filter((l) => l.resource.kind === "host-device" && l.resource.host === name);
	if (held.length > 0) {
		reportError(
			ctx,
			SCOPE,
			`${name} still backs ${held.length} lease(s): release them first (warden release ${held.map((l) => l.id).join(" ")})`
		);
		return 1;
	}
	const hostId = getHost(ctx.store(), name)?.relay?.hostId;
	if (!deleteHost(ctx.store(), name)) return reportClaimFailure(ctx, SCOPE, `HOST_UNKNOWN: no host named ${name}`);
	rmSync(hostKnownHosts(wardenHome(ctx.env), name), { force: true });
	if (hostId !== undefined) dropTicket(ctx.env, hostId);
	emit(ctx, opts.json === true, { removed: name }, `removed ${name}`);
	return 0;
}

/** `{ findings: [{ kind }] }` from the host's `doctor --leases --json` → `2 device_missing, 1 stale_claim_key`. */
function findingKinds(json: unknown): { count: number; kinds: string } | undefined {
	const findings: unknown = typeof json === "object" && json !== null ? Reflect.get(json, "findings") : undefined;
	if (!Array.isArray(findings)) return undefined;
	const counts = new Map<string, number>();
	for (const f of findings) {
		const kind: unknown = typeof f === "object" && f !== null ? Reflect.get(f, "kind") : undefined;
		const name = typeof kind === "string" ? kind : "other";
		counts.set(name, (counts.get(name) ?? 0) + 1);
	}
	const kinds = [...counts].map(([kind, n]) => `${n} ${kind}`).join(", ");
	return { count: findings.length, kinds };
}

/**
 * The host's own lease registry. Drift there (stale rows of deleted devices, orphan claim keys) is the host's
 * housekeeping, not a link problem: a warning. Only a call that broke (ssh dropped, refused, no findings) fails.
 */
function leasesCheck(ran: Awaited<ReturnType<typeof wardenJson>>): HostCheck {
	if (!ran.success) return { name: "leases", ok: false, detail: ran.error };
	const failure = remoteFailure(ran.data.json);
	if (failure !== undefined) return { name: "leases", ok: false, detail: failure.message };
	if (ran.data.exitCode === 0) return { name: "leases", ok: true, detail: "no drift" };
	const found = findingKinds(ran.data.json);
	if (found === undefined || found.count === 0) {
		return { name: "leases", ok: false, detail: `doctor --leases exited ${ran.data.exitCode}` };
	}
	const hint = "run warden doctor --leases --fix on the host";
	return hostWarning("leases", `${found.count} finding(s) on the host: ${found.kinds} (${hint})`, hint);
}

type ToolRow = { name: "simctl" | "adb" | "emulator"; status: "ok" | "missing" | "unread" };

type PlatformTools = {
	name: "ios" | "android";
	platform: "iOS" | "Android";
	tools: readonly ToolRow["name"][];
	found: string;
	fix: string;
};

const PLATFORM_TOOLS: readonly PlatformTools[] = [
	{ name: "ios", platform: "iOS", tools: ["simctl"], found: "simctl available", fix: "install Xcode there" },
	{
		name: "android",
		platform: "Android",
		tools: ["adb", "emulator"],
		found: "adb and emulator found",
		fix: "set ANDROID_HOME for the commands it serves",
	},
];

/** One tool's row in the host's `doctor --json` (`{ checks: [{ name, status }] }`); `unread` when there is none. */
function toolRow(json: unknown, name: ToolRow["name"]): ToolRow {
	const rows: unknown = typeof json === "object" && json !== null ? Reflect.get(json, "checks") : undefined;
	const row: unknown = Array.isArray(rows)
		? rows.find((r: unknown) => typeof r === "object" && r !== null && Reflect.get(r, "name") === name)
		: undefined;
	if (typeof row !== "object" || row === null) return { name, status: "unread" };
	return { name, status: Reflect.get(row, "status") === "ok" ? "ok" : "missing" };
}

/** A host that says it is not a Mac: it has no `simctl`, and nothing to install would give it one. */
function runsNoIos(json: unknown): boolean {
	const os: unknown = typeof json === "object" && json !== null ? Reflect.get(json, "os") : undefined;
	return typeof os === "string" && os !== "darwin";
}

/** A Linux host's failing `kvm` row: its emulator cannot boot. Only Linux hosts have the row. */
function kvmProblem(json: unknown): string | undefined {
	const rows: unknown = typeof json === "object" && json !== null ? Reflect.get(json, "checks") : undefined;
	if (!Array.isArray(rows)) return undefined;
	const row: unknown = rows.find(
		(r: unknown) => typeof r === "object" && r !== null && Reflect.get(r, "name") === "kvm"
	);
	if (typeof row !== "object" || row === null || Reflect.get(row, "status") === "ok") return undefined;
	const detail: unknown = Reflect.get(row, "detail");
	return typeof detail === "string" ? detail : "KVM is not usable there";
}

/** Why the host's tool report cannot be used, when it cannot. */
function unreadable(ran: Awaited<ReturnType<typeof wardenJson>>): string | undefined {
	if (!ran.success) return ran.error;
	return remoteFailure(ran.data.json)?.message;
}

/**
 * Whether the host can do iOS and Android, from its own `doctor --json` run through the same key (so the same env a
 * claim gets). Never fails the doctor: a host may serve one platform only. A missing or unreadable tool is a warning.
 * The host's exit code is ignored: its doctor exits 1 for unrelated core rows and still reports the tools.
 */
function toolChecks(ran: Awaited<ReturnType<typeof wardenJson>>): HostCheck[] {
	const why = unreadable(ran);
	const json = ran.success && why === undefined ? ran.data.json : undefined;
	return PLATFORM_TOOLS.map(({ name, platform, tools, found, fix }): HostCheck => {
		if (name === "ios" && runsNoIos(json)) return { name, ok: true, detail: "not a Mac: Android emulators only" };
		const rows = tools.map((tool) => toolRow(json, tool));
		const missing = rows.filter((r) => r.status === "missing").map((r) => r.name);
		if (missing.length > 0) {
			const detail = `${missing.join(" and ")} not found on the host (${fix}) — ${platform} claims will fail`;
			return hostWarning(name, detail, fix);
		}
		const kvm = name === "android" ? kvmProblem(json) : undefined;
		if (kvm !== undefined) return hostWarning(name, `${kvm} — ${platform} claims will fail`);
		if (rows.some((r) => r.status === "unread")) {
			const reason = why ?? "its doctor --json has no such row";
			return hostWarning(name, `could not read the host's tools: ${reason}`);
		}
		return { name, ok: true, detail: found };
	});
}

/**
 * The host's own `sshd-stream-forward` row (`doctor-sshd.ts`), from the same `doctor --json`: whether its sshd lets a
 * granted key open remote Unix-socket forwards. A warning at most; a host with no such row (an older warden, a
 * relayed runner, no grant in its `authorized_keys`) has no check.
 */
function sshForwardingCheck(ran: Awaited<ReturnType<typeof wardenJson>>): HostCheck[] {
	const rows: unknown =
		ran.success && typeof ran.data.json === "object" && ran.data.json !== null
			? Reflect.get(ran.data.json, "checks")
			: undefined;
	const row: unknown = Array.isArray(rows)
		? rows.find((r: unknown) => typeof r === "object" && r !== null && Reflect.get(r, "name") === SSHD_STREAM_FORWARD)
		: undefined;
	if (typeof row !== "object" || row === null) return [];
	const said: unknown = Reflect.get(row, "detail");
	const fix: unknown = Reflect.get(row, "hint");
	const detail = sanitizeLine(typeof said === "string" ? said : "");
	return Reflect.get(row, "status") === "ok"
		? [{ name: "ssh-forwarding", ok: true, detail }]
		: [hostWarning("ssh-forwarding", detail, typeof fix === "string" ? sanitizeLine(fix) : undefined)];
}

/**
 * Live view on the host (`__device-stream --check`): the `warden-stream` it would run. Never fails the doctor (a
 * host without it still drives devices); a warning names the fix.
 */
async function streamCheck(ctx: CommandContext, host: HostRecord): Promise<HostCheck> {
	const ran = await runOnHost(ctx, host, wardenArgv(host, ["__device-stream", "--check"]));
	const warning = (detail: string, hint?: string) => hostWarning("stream", detail, hint);
	if (!ran.success) return warning(ran.error);
	const line = parseJsonOutput(ran.data.stdout);
	const field = (key: string): unknown =>
		typeof line === "object" && line !== null ? Reflect.get(line, key) : undefined;
	if (field("t") === "check" && typeof field("publisher") === "string") {
		return { name: "stream", ok: true, detail: `warden-stream at ${String(field("publisher"))}` };
	}
	if (field("t") === "error" && typeof field("message") === "string") {
		return warning(`live view unavailable: ${String(field("message"))}`);
	}
	const hint = `\`warden host setup ${host.name}\` again`;
	return warning(
		`live view unavailable: the host's warden has no \`__device-stream\` (${lastLines(ran.data.stderr || ran.data.stdout) || `exit ${ran.data.exitCode}`}); ${hint}`,
		hint
	);
}

/** A Tailscale-only runner: whether the two machines talk straight or through a DERP relay. Never fails the doctor. */
async function pathCheck(ctx: CommandContext, hostId: string): Promise<HostCheck> {
	const url = lastDirectUrl(ctx.env, hostId);
	const target = url === undefined ? undefined : directTarget(url);
	const path = target === undefined ? undefined : await tailnetPath(ctx.exec, new URL(target.url).hostname);
	if (path?.kind === "direct") return { name: "path", ok: true, detail: "Tailscale, direct" };
	const detail =
		path?.kind === "derp"
			? `Tailscale, through its DERP relay ${path.region}: encrypted end to end, but slower. A firewall or NAT blocks the direct path`
			: "Tailscale; could not read the path from tailscale ping";
	return hostWarning("path", detail);
}

/**
 * Reach, auth and version (`version --json`), then the host's own lease drift report (`doctor --leases --json`), its
 * iOS and Android tools and its sshd's remote Unix-socket forwards (`doctor --json`) and its live-view publisher
 * (`__device-stream --check`). Exit 1 only for the link; drift, missing tools, an sshd that allows those forwards and
 * no publisher are `warn` lines.
 */
async function hostChecks(ctx: CommandContext, host: HostRecord) {
	const link: HostCheck[] = [];
	const there: HostCheck[] = [];
	// a runner updates itself, so it is often on another version than this laptop: said, never a failure
	const version = await hostVersion(ctx, host, { allowSkew: host.relay !== undefined });
	const mine = currentBuild().version;
	const skew = version.success && version.data !== mine ? ` (this laptop: ${mine})` : "";
	link.push({
		name: "warden",
		ok: version.success,
		detail: version.success ? `${version.data}${skew}` : version.error,
	});
	let leases: unknown;
	if (version.success) {
		// read again: the dial may have learned that the runner is now reached another way
		const now = getHost(ctx.store(), host.name) ?? host;
		putHost(ctx.store(), { ...now, version: version.data });
		if (now.relay?.network === "tailnet") link.push(await pathCheck(ctx, now.relay.hostId));
		const ran = await wardenJson(ctx, host, ["doctor", "--leases", "--json"]);
		leases = ran.success ? ran.data.json : undefined;
		there.push(leasesCheck(ran));
		const hostDoctor = await wardenJson(ctx, host, ["doctor", "--json"]);
		there.push(...toolChecks(hostDoctor), ...sshForwardingCheck(hostDoctor));
		there.push(await streamCheck(ctx, host));
	}
	return { version, link, there, leases };
}

async function doctor(ctx: CommandContext, name: string, opts: { json?: true }): Promise<number> {
	const host = await resolveHostRecord(ctx, name);
	if (!host.success) return reportHostFailure(ctx, SCOPE, host.error);
	const json = opts.json === true;
	const { version, link, there, leases } = await whileChecking(ctx, json, `checking ${name}…`, (c) =>
		hostChecks(c, host.data)
	);
	const checks = [...link, ...there];
	const ok = checks.every((c) => c.ok);
	emitDoctor(ctx, {
		json,
		data: { host: name, ok, checks, leases },
		scope: "host doctor",
		subject: name,
		groups: [
			{ title: "Connection", rows: link.map(hostRow) },
			{ title: "On the host", rows: there.map(hostRow) },
		],
	});
	if (!version.success) return reportHostFailure(ctx, SCOPE, version.error);
	return ok ? 0 : 1;
}

type SetupOpts = {
	setupIdentity?: string;
	binary?: string;
	installDir?: string;
	authorizedKeys?: string;
	golden?: true;
	helper?: boolean;
	json?: true;
};

async function setup(ctx: CommandContext, deps: HostDeps, name: string, opts: SetupOpts): Promise<number> {
	const host = lookupHost(ctx, name);
	if (!host.success) return reportClaimFailure(ctx, SCOPE, host.error);
	const done = await setupHost(ctx, host.data, {
		...(opts.setupIdentity !== undefined ? { setupIdentity: opts.setupIdentity } : {}),
		...(opts.binary !== undefined ? { binary: opts.binary } : {}),
		...(opts.installDir !== undefined ? { installDir: opts.installDir } : {}),
		...(opts.authorizedKeys !== undefined ? { authorizedKeys: opts.authorizedKeys } : {}),
		...(opts.golden ? { golden: true } : {}),
		...(opts.helper === false ? { noHelper: true } : {}),
		...(deps.upload ? { upload: deps.upload } : {}),
		log: (line) => note(ctx, line),
	});
	if (!done.success) return reportClaimFailure(ctx, SCOPE, done.error);
	if (done.data.helper === "failed")
		warn(ctx, `${name}: the iOS helper could not be fetched (run warden doctor there)`);
	emit(
		ctx,
		opts.json === true,
		done.data,
		`${name} is set up: warden ${done.data.version} at ${done.data.wardenPath}, this laptop granted as ${done.data.machineId}`
	);
	return 0;
}

type GrantOpts = {
	key?: string;
	machine?: string;
	user?: string;
	authorizedKeys?: string;
	warden?: string;
	replace?: true;
	bareAndroid?: true;
	json?: true;
};

function grant(ctx: CommandContext, opts: GrantOpts): number {
	if (opts.key === undefined) {
		reportError(ctx, SCOPE, "--key <public key or .pub file> is required");
		return 1;
	}
	const granted = grantKey(
		ctx,
		{
			key: opts.key,
			...(opts.machine !== undefined ? { machine: opts.machine } : {}),
			...(opts.user !== undefined ? { user: opts.user } : {}),
			...(opts.authorizedKeys !== undefined ? { authorizedKeys: opts.authorizedKeys } : {}),
			...(opts.warden !== undefined ? { warden: opts.warden } : {}),
			...(opts.replace === true ? { replace: true } : {}),
			...(opts.bareAndroid === true ? { bareAndroid: true } : {}),
		},
		ctx.now()
	);
	if (!granted.success) {
		reportError(ctx, SCOPE, granted.error);
		return 1;
	}
	const saved = saveHostEnv(ctx.env);
	if (!saved.success)
		warn(ctx, `${saved.error}: a granted laptop runs without this shell's PATH and Android variables`);
	emit(
		ctx,
		opts.json === true,
		granted.data,
		`granted ${granted.data.user}@${granted.data.machineId} (${granted.data.fingerprint}) in ${granted.data.authorizedKeys}${granted.data.bareAndroid ? "; it may forward port 8081" : ""}`
	);
	return 0;
}

function revoke(ctx: CommandContext, opts: { key?: string; authorizedKeys?: string; json?: true }): number {
	if (opts.key === undefined) {
		reportError(ctx, SCOPE, "--key <fingerprint, public key or .pub file> is required");
		return 1;
	}
	const revoked = revokeKey(ctx, {
		key: opts.key,
		...(opts.authorizedKeys !== undefined ? { authorizedKeys: opts.authorizedKeys } : {}),
	});
	if (!revoked.success) {
		reportError(ctx, SCOPE, revoked.error);
		return 1;
	}
	emit(ctx, opts.json === true, revoked.data, `revoked ${revoked.data.fingerprint}`);
	return 0;
}

function grants(ctx: CommandContext, opts: { json?: true }): number {
	const all = listGrants(ctx.store());
	emit(
		ctx,
		opts.json === true,
		{ grants: all },
		all.length === 0
			? "no laptops granted on this host"
			: table(
					ctx,
					["FINGERPRINT", "MACHINE", "USER"],
					all.map((g) => [g.fingerprint, g.machineId, g.user])
				)
	);
	return 0;
}

/**
 * `warden host`: drive the devices of another Mac over ssh. On the laptop: `add` / `ls` / `rm` / `doctor` /
 * `setup`. On the host: `grant` / `revoke` / `grants` (who may come in through the forced `__host-serve`).
 */
async function run(ctx: CommandContext, deps: HostDeps, name: string, args: string[]): Promise<number> {
	if (args.length === 0) {
		reportError(ctx, "host run", "nothing to run: warden host run <name> -- <warden command…>");
		return 1;
	}
	const resolved = await resolveHostRecord(ctx, name);
	if (!resolved.success) return reportHostFailure(ctx, "host run", resolved.error);
	const { runPassthrough } = await import("../hosts/passthrough");
	return runPassthrough(ctx, name, args, {
		tty: ctx.ui.interactive,
		...(deps.passthrough ? { spawn: deps.passthrough } : {}),
	});
}

async function fetchEvidence(
	ctx: CommandContext,
	deps: HostDeps,
	name: string,
	kind: string,
	id: string,
	opts: { out?: string; json?: true }
): Promise<number> {
	if (kind !== "perf") {
		reportError(ctx, "host fetch", `${kind}: only perf sessions can be fetched (warden host fetch <name> perf <id>)`);
		return 1;
	}
	const resolved = await resolveHostRecord(ctx, name);
	if (!resolved.success) return reportHostFailure(ctx, "host fetch", resolved.error);
	const { fetchPerfFromHost } = await import("../hosts/evidence");
	const got = await fetchPerfFromHost(ctx, name, id, opts.out, deps.fetch ? { spawn: deps.fetch } : {});
	if (!got.success) return reportHostFailure(ctx, "host fetch", got.error);
	emit(ctx, opts.json === true, { host: name, session: id, dir: got.data }, got.data);
	return 0;
}

async function key(ctx: CommandContext, opts: { json?: true }): Promise<number> {
	const made = await ensureLaptopKey(ctx);
	if (!made.success) {
		reportError(ctx, "host key", made.error);
		return 1;
	}
	emit(ctx, opts.json === true, { publicKey: made.data.publicKey, identity: made.data.path }, made.data.publicKey);
	return 0;
}

async function uplink(ctx: CommandContext, opts: { tokenFile?: string; preflight?: true }): Promise<number> {
	return (await import("../hosts/uplink-run")).uplinkHost(ctx, opts);
}

/** The code is never an argument: argv shows in `ps` and lands in shell history. */
async function enroll(
	ctx: CommandContext,
	deps: HostDeps,
	opts: EnrollFlags,
	stray: readonly string[]
): Promise<number> {
	if (stray.length > 0) {
		reportError(
			ctx,
			"host enroll",
			"the enrollment code is read from the prompt, --token-file or stdin, never as an argument (argv shows in ps and shell history): if you typed it, it is in your shell history now, so ask for a new one"
		);
		return 1;
	}
	return (await import("../hosts/enroll")).enrollHost(ctx, opts, deps.enroll);
}

async function unenroll(ctx: CommandContext, deps: HostDeps, opts: { json?: true }): Promise<number> {
	return (await import("../hosts/enroll")).unenrollHost(ctx, opts, deps.enroll);
}

async function service(ctx: CommandContext, deps: HostDeps, action: ServiceAction, opts: { json?: true }) {
	return (await import("../hosts/enroll")).hostService(ctx, action, opts, deps.enroll);
}

async function localDoctor(ctx: CommandContext, deps: HostDeps, opts: { json?: true }): Promise<number> {
	return (await import("../hosts/service-doctor")).hostLocalDoctor(ctx, opts, deps.enroll);
}

async function bootstrap(ctx: CommandContext, deps: HostDeps, opts: { json?: true }): Promise<number> {
	return (await import("../hosts/bootstrap")).bootstrapHost(ctx, opts, { ...deps.enroll, ...deps.bootstrap });
}

async function attach(ctx: CommandContext, opts: AttachFlags): Promise<number> {
	const { attachHost } = await import("../hosts/attach-run");
	return attachHost(ctx, opts);
}

export function createHostCommand(deps: HostDeps = {}) {
	return defineCommand({
		name: "host",
		group: "Devices",
		summary:
			"drive sims / emulators on other Macs (ssh hosts and your organization's runners): add, setup, doctor, run, fetch, ls, rm (runner side: enroll, service, grant, revoke)",
		register: (cmd, ctx, done) => {
			cmd
				.command("add")
				.description("record a Mac to drive over ssh and pin its host key (first contact)")
				.argument("<name>", "short name for the host")
				.option("--ssh <target>", "user@host[:port]")
				.option("--identity <file>", "ssh key for the setup shell (default: ssh's own)")
				.option("--proxy-command <cmd>", "ssh ProxyCommand (cloudflared, tailscale nc, an SSM bridge)")
				.option("--jump <host>", "ssh jump host (ProxyJump), for a host with no inbound")
				.option("--host-key <key>", "pin this host key (`ssh-ed25519 AAAA…`) instead of trusting the first one seen")
				.option("--granted", "the host already grants this laptop's key (host attach): use it, no setup")
				.option(
					"--cloud",
					"reach your organization's runner through the relay (its background service, or a hosted Mac), not ssh"
				)
				.option("--host-id <id>", "with --cloud: which of the account's hosts (default: the one named <name>)")
				.option("--json", "machine-readable output")
				.action(async (name, opts) => done(await add(ctx, name, opts)));
			cmd
				.command("key")
				.description("print this laptop's warden key (made on first use), to grant on a host or pass to host attach")
				.option("--json", "machine-readable output")
				.action(async (opts) => done(await key(ctx, opts)));
			cmd
				.command("attach")
				.description("on a machine with no inbound ssh (a CI runner): a user-level sshd that lets one laptop key in")
				.option("--grant <key>", "the laptop's key (warden host key there): public key line or .pub file")
				.option("--as <name>", "the name to give this host on the laptop", "ci")
				.option("--listen <addr>", "sshd listen address", "127.0.0.1")
				.option("--port <port>", "sshd port (default: a free one)")
				.option("--tailscale", "listen on this machine's tailnet address (tailscale ip -4)")
				.option(
					"--advertise <addr>",
					"the address the laptop dials (a userspace tailscaled's IP, a NAT); sshd stays on --listen"
				)
				.option("--jump <target>", "dial out to this bastion (user@host) and forward its --jump-port here")
				.option("--jump-port <port>", "the bastion's loopback port that reaches this sshd")
				.option("--jump-identity <file>", "ssh key for the bastion")
				.option("--for <duration>", "stop after this long (default: until Ctrl-C / SIGTERM)")
				.option("--bare-android", "also let the key forward port 8081 (dev --host, bare Android)")
				.option("--json", "machine-readable output")
				.action(async (opts) => done(await attach(ctx, opts)));
			cmd
				.command("uplink")
				.description(
					"on an enrolled runner: keep an outbound link to the relay so laptops reach it with no inbound at all"
				)
				.option("--token-file <file>", "the host credential (default: the one warden host enroll saved)")
				.addOption(
					new Option("--preflight", "check that this warden could run the uplink, without dialling").hideHelp()
				)
				.action(async (opts) => done(await uplink(ctx, opts)));
			cmd
				.command("enroll")
				.description(
					"on the runner (a Mac, Linux or WSL2): join an org with a one-time code from the web app, then run the uplink in the background"
				)
				.option("--token-file <file>", "read the enrollment code from this file (default: hidden prompt, or stdin)")
				.option(
					"--api <url>",
					"the warden-api that made the code (default: $WARDEN_API_URL, else your login's, else the hosted one)"
				)
				.option("--no-service", "do not install or start the background service (run warden host uplink yourself)")
				.option("--json", "machine-readable output")
				.allowExcessArguments()
				.action(async (opts, command) => done(await enroll(ctx, deps, opts, command.args)));
			cmd
				.command("bootstrap")
				.description(
					"on a Mac a server started: enroll with the code piped on stdin, start the uplink service, report how it went"
				)
				.option("--json", "machine-readable output")
				.action(async (opts) => done(await bootstrap(ctx, deps, opts)));
			cmd
				.command("unenroll")
				.description("on the runner: stop and remove the uplink service, delete the credential and the pin")
				.option("--json", "machine-readable output")
				.action(async (opts) => done(await unenroll(ctx, deps, opts)));
			const svc = cmd
				.command("service")
				.description("on the runner: the uplink's background service (a LaunchAgent, or a systemd user service)");
			for (const [action, about] of [
				["status", "show whether the uplink service is installed and running (exit 1 when not running)"],
				["start", "install (from the enrollment) and start the uplink service; already running = restart it"],
				["stop", "stop the uplink service until the next login, boot or service start"],
			] as const) {
				const sub = svc
					.command(action)
					.description(about)
					.option("--json", "machine-readable output")
					.action(async (opts) => done(await service(ctx, deps, action, opts)));
				if (action === "start") sub.alias("restart");
			}
			cmd
				.command("auto-update")
				.description("on the runner: whether it may update warden by itself; off here beats the web app's setting")
				.argument("[action]", "on | off | status", "status")
				.option("--json", "machine-readable output")
				.action(async (action, opts) => done((await import("../hosts/update-run")).hostAutoUpdate(ctx, action, opts)));
			cmd
				.command("logs")
				.description(
					"on the host: commands other machines ran here, the uplink's status and lease events, by time (--follow to tail)"
				)
				.option("--since <duration>", "start this long ago, e.g. 1h (default: 24h; with --follow: new only)")
				.option("--follow", "keep printing new entries (polls every 1 s) until Ctrl-C; with --json, NDJSON")
				.option("--json", "machine-readable output")
				.action(async (opts) => done(await (await import("../hosts/activity-run")).runHostLogs(ctx, opts)));
			cmd
				.command("setup")
				.description("install this warden on the host (no sudo), fetch its helper, grant this laptop's key")
				.argument("<name>", "host name")
				.option(
					"--setup-identity <file>",
					"ssh key that opens a normal shell on the host (default: the one the last setup used, else --identity)"
				)
				.option("--binary <file>", "install this warden binary (a dev / local build) instead of the release")
				.option("--install-dir <dir>", "where warden goes on the host (default: ~/.local/bin)")
				.option("--authorized-keys <file>", "the host's authorized_keys (default: ~/.ssh/authorized_keys)")
				.option("--golden", "also build the iOS golden image there (minutes)")
				.option("--no-helper", "skip fetching the iOS driver helper there")
				.option("--json", "machine-readable output")
				.action(async (name, opts) => done(await setup(ctx, deps, name, opts)));
			cmd
				.command("doctor")
				.description(
					"check a host: reachable, key accepted, same warden version, iOS / Android tools, lease drift there; no name = this enrolled runner (service, sleep, auto-login, Remote Login)"
				)
				.argument("[name]", "host name (omit on an enrolled runner)")
				.option("--json", "machine-readable output")
				.action(async (name, opts) =>
					done(name === undefined ? await localDoctor(ctx, deps, opts) : await doctor(ctx, name, opts))
				);
			cmd
				.command("run")
				.description("run one allowed warden command on the host (perf, golden ls/ensure, builds ls, capacity, queue)")
				.argument("<name>", "host name")
				.argument("[args...]", "the warden command and its flags, after --")
				.allowUnknownOption()
				.action(async (name, args) => done(await run(ctx, deps, name, args)));
			cmd
				.command("fetch")
				.description("copy a perf session's files back from the host (into this machine's perf dir)")
				.argument("<name>", "host name")
				.argument("<kind>", "perf")
				.argument("<id>", "the perf session id")
				.option("--out <dir>", "put it here instead (default: $WARDEN_HOME/perf, where warden perf report reads)")
				.option("--json", "machine-readable output")
				.action(async (name, kind, id, opts) => done(await fetchEvidence(ctx, deps, name, kind, id, opts)));
			cmd
				.command("ls")
				.description("list hosts and your organization's runners")
				.option("--json", "machine-readable output")
				.action(async (opts) => done(await ls(ctx, opts)));
			cmd
				.command("rm")
				.description("forget a host")
				.argument("<name>", "host name")
				.option("--json", "machine-readable output")
				.action((name, opts) => done(rm(ctx, name, opts)));
			cmd
				.command("grant")
				.description("on the host: let a laptop key in, through the forced warden __host-serve")
				.option("--key <key>", "the laptop's public key line or .pub file (comment warden:<machine>:<user>)")
				.option("--machine <id>", "machine id when the key comment has none")
				.option("--user <name>", "user name when the key comment has none")
				.option("--authorized-keys <file>", "default ~/.ssh/authorized_keys")
				.option("--warden <path>", "the warden the forced command runs (default: this one)")
				.option("--replace", "revoke another key already granted to this machine id")
				.option("--bare-android", "also let the key forward port 8081 (dev --host, bare Android)")
				.option("--json", "machine-readable output")
				.action((opts) => done(grant(ctx, opts)));
			cmd
				.command("revoke")
				.description("on the host: remove a laptop's grant and its authorized_keys line")
				.option("--key <key>", "fingerprint (SHA256:…), public key line or .pub file")
				.option("--authorized-keys <file>", "default ~/.ssh/authorized_keys")
				.option("--json", "machine-readable output")
				.action((opts) => done(revoke(ctx, opts)));
			cmd
				.command("grants")
				.description("on the host: list the laptops granted")
				.option("--json", "machine-readable output")
				.action((opts) => done(grants(ctx, opts)));
		},
	});
}

export const hostCommand = createHostCommand();
