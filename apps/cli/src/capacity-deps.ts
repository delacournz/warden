import {
	type Budget,
	type CapacityConfig,
	type Cost,
	capacityBlock,
	deviceCost,
	explain,
	fits,
	hostBudget,
	hostUsage,
	maxConcurrent,
	UNLIMITED_BUDGET,
	ZERO_COST,
} from "@delacour/warden-core/capacity";
import type { CapacityDeps } from "@delacour/warden-core/claim";
import type { CapacityReason } from "@delacour/warden-core/claim-errors";
import { type HostFacts, type MemoryPressure, memoryPressure, readHostFacts } from "@delacour/warden-core/host";
import { markWardenDevices } from "@delacour/warden-core/inventory";
import { isCi } from "@delacour/warden-core/owner";
import { isTimedOutError } from "@delacour/warden-core/providers/ios";
import type { InventoryDevice, Owner, Platform } from "@delacour/warden-core/types";
import { type AsyncResult, err, ok } from "@delacour/warden-types/result";
import { stopHelperAfter } from "./agent-ui/stop-helper-after";
import { CAPACITY_ADMISSION_ENABLED } from "./capacity-switch";
import { closeSimWindowsAfter } from "./close-sim-windows-after";
import type { CommandContext } from "./context";
import { providerFor } from "./providers";

export const CAPACITY_PLATFORMS: readonly Platform[] = ["ios", "android"];

/** Whether the env asks for host-spec limits: `WARDEN_CAPACITY=on` (or 1 / true / yes). Unset or anything else does not. */
export function capacityOptIn(env: Record<string, string | undefined>): boolean {
	const value = env.WARDEN_CAPACITY?.trim().toLowerCase();
	return value === "on" || value === "1" || value === "true" || value === "yes";
}

/**
 * Whether host-spec limits (the RAM / CPU budget, the boot queue, a `--max` grown to the budget) gate claims: the
 * env opts in ({@link capacityOptIn}) and {@link CAPACITY_ADMISSION_ENABLED} is on. It is off now, so nothing is
 * enforced and warden boots what is asked for. An explicit `--max` / profile `max` is a user choice and always holds.
 */
export function capacityEnabled(env: Record<string, string | undefined>): boolean {
	return CAPACITY_ADMISSION_ENABLED && capacityOptIn(env);
}

/**
 * Capacity overrides from env: `WARDEN_CAPACITY_MAX` (hard unit cap) and `WARDEN_CAPACITY_HEADROOM_GB`.
 * In CI the headroom defaults to 0 (a 7 GB runner has nothing to spare); an explicit value wins.
 * A bad value is skipped and reported in `problems`. There is no `~/.warden` user config file, and the
 * project `warden.config.ts` is per repo, so env is the one machine-wide override for now.
 */
export function capacityConfigFromEnv(env: Record<string, string | undefined>): {
	config: CapacityConfig;
	problems: string[];
} {
	const config: CapacityConfig = {};
	const problems: string[] = [];
	const read = (name: string, min: number, strict: boolean): number | undefined => {
		const raw = env[name];
		if (raw === undefined || raw.trim() === "") return undefined;
		const n = Number(raw);
		if (!Number.isFinite(n) || (strict ? n <= min : n < min)) {
			problems.push(`${name}=${raw} must be a number ${strict ? ">" : ">="} ${min} — ignored`);
			return undefined;
		}
		return n;
	};
	const max = read("WARDEN_CAPACITY_MAX", 0, true);
	if (max !== undefined) config.max = max;
	const headroom = read("WARDEN_CAPACITY_HEADROOM_GB", 0, false);
	if (headroom !== undefined) config.headroomGb = headroom;
	else if (isCi(env)) config.headroomGb = 0;
	return { config, problems };
}

/** Host facts + budget + config: what `warden capacity` prints and the claim gate enforces. */
export type CapacityBasis = { host: HostFacts; budget: Budget; config: CapacityConfig };

export async function readCapacityBasis(ctx: CommandContext): Promise<CapacityBasis> {
	const { config, problems } = capacityConfigFromEnv(ctx.env);
	for (const problem of problems) ctx.err(`warden: ${problem}`);
	const host = await (ctx.hostFacts?.() ?? readHostFacts(ctx.exec));
	return { host, budget: hostBudget(host, config), config };
}

/** `unanswered`: platforms whose listing ran out of time. Their devices are unknown, and are not in `devices`. */
export type HostInventory = { devices: InventoryDevice[]; unanswered: Platform[] };

/** Every device on the host, both platforms; a platform whose toolchain is missing contributes none. */
export function hostInventoryReport(ctx: CommandContext, owner: Owner): () => Promise<HostInventory> {
	return async () => {
		const lists = await Promise.all(
			CAPACITY_PLATFORMS.map(async (platform) => {
				const inventory = await providerFor(platform, ctx, owner).inventory();
				if (inventory.success) {
					return {
						platform,
						unanswered: false,
						devices: markWardenDevices(inventory.data, ctx.store().listDevices(platform)),
					};
				}
				return { platform, unanswered: isTimedOutError(inventory.error), devices: [] };
			})
		);
		return {
			devices: lists.flatMap((l) => l.devices),
			unanswered: lists.filter((l) => l.unanswered).map((l) => l.platform),
		};
	};
}

/** {@link hostInventoryReport}'s devices: what the claim gate counts. */
export function hostInventoryOf(ctx: CommandContext, owner: Owner): () => AsyncResult<InventoryDevice[]> {
	return async () => ok((await hostInventoryReport(ctx, owner)()).devices);
}

export const pressureOf = (ctx: CommandContext) => (): AsyncResult<MemoryPressure> => memoryPressure(ctx.exec);

/** The budget something that sizes itself to the host should use: the real one when limits are on, else none. */
export function enforcedBudget(env: Record<string, string | undefined>, basis: CapacityBasis): Budget {
	return capacityEnabled(env) ? basis.budget : UNLIMITED_BUDGET;
}

/** Capacity gate deps for a claim; undefined while limits are not enforced ({@link capacityEnabled}). */
export async function buildCapacityDeps(ctx: CommandContext, owner: Owner): Promise<CapacityDeps | undefined> {
	return capacityEnabled(ctx.env) ? capacityDepsOf(ctx, owner) : undefined;
}

/** The gate deps themselves, whether or not limits are enforced. Claims go through {@link buildCapacityDeps}. */
export async function capacityDepsOf(ctx: CommandContext, owner: Owner): Promise<CapacityDeps> {
	const { budget, config } = await readCapacityBasis(ctx);
	return {
		budget,
		config,
		hostInventory: hostInventoryOf(ctx, owner),
		pressure: pressureOf(ctx),
		shutdownIdle: async (device) => {
			const result = await providerFor(device.platform, ctx, owner).shutdown(device.id);
			if (!result.success) return err(result.error);
			await stopHelperAfter(ctx)(device.id);
			// a window left open is cosmetic: the device is down, which is what the gate asked for
			if (device.platform === "ios") await closeSimWindowsAfter(ctx, [{ udid: device.id, name: device.name }]);
			return ok(undefined);
		},
	};
}

export type PlatformUsage = { booted: number; warden: number; foreign: number; memMb: number; units: number };

/** `slimmed` = iOS ids whose store record says `sim slim` ran; those cost the slim figure. */
function usageOf(
	devices: readonly InventoryDevice[],
	platform: Platform,
	cost: Cost,
	slimCost: Cost,
	slimmed: ReadonlySet<string>
): PlatformUsage {
	const booted = devices.filter((d) => d.platform === platform && (d.state === "booted" || d.state === "booting"));
	const warden = booted.filter((d) => d.wardenCreated || d.golden === true).length;
	return {
		booted: booted.length,
		warden,
		foreign: booted.length - warden,
		memMb: booted.reduce((sum, d) => sum + (slimmed.has(d.id) ? slimCost : cost).memMb, 0),
		units: booted.length * cost.cpu,
	};
}

/**
 * Per platform, what booting one more device would run out of now (null = it fits): the claim gate's own
 * `fits` + `capacityBlock` over the same usage, with a new iOS sim counted slim as claims count it.
 */
function nextBootBlock(
	used: Cost,
	slimCosts: Record<Platform, Cost>,
	costs: Record<Platform, Cost>,
	budget: Budget,
	held: boolean
): Record<Platform, CapacityReason | null> {
	return Object.fromEntries(
		CAPACITY_PLATFORMS.map((p) => {
			const need = p === "ios" ? slimCosts.ios : costs[p];
			return [p, capacityBlock(fits(used, need, budget), held) ?? null];
		})
	) as Record<Platform, CapacityReason | null>;
}

/** What the capacity figures are computed from: read once from the host and the store. */
export type CapacityInputs = {
	enforced: boolean;
	basis: CapacityBasis;
	devices: readonly InventoryDevice[];
	/** platforms whose device listing ran out of time: `devices` has none of theirs, which does not mean none exist */
	unanswered: readonly Platform[];
	/** memory pressure, or `unknown` when it could not be read */
	pressure: MemoryPressure | "unknown";
	/** iOS ids whose store record says `sim slim` ran */
	slimmed: ReadonlySet<string>;
};

/** The numbers `warden capacity` prints and a host's `stat` reports, from one set of inputs. */
export type CapacityFigures = {
	costs: Record<Platform, Cost>;
	slimCosts: Record<Platform, Cost>;
	usage: Record<Platform, PlatformUsage>;
	/** the one usage figure a claim is admitted against */
	used: Cost;
	concurrent: Record<Platform, number>;
	explain: string;
	blocked: Record<Platform, CapacityReason | null>;
};

/** Read the inputs: host facts + budget (problems on stderr), inventory of both platforms, pressure, slim marks. */
export async function readCapacityInputs(ctx: CommandContext, owner: Owner): Promise<CapacityInputs> {
	const enforced = capacityEnabled(ctx.env);
	const basis = await readCapacityBasis(ctx);
	const inventory = await hostInventoryReport(ctx, owner)();
	const pressure = await pressureOf(ctx)();
	const slimmed = new Set(
		ctx
			.store()
			.listDevices("ios")
			.filter((r) => r.slimmedAt !== undefined)
			.map((r) => r.id)
	);
	return {
		enforced,
		basis,
		devices: inventory.devices,
		unanswered: inventory.unanswered,
		pressure: pressure.success ? pressure.data : "unknown",
		slimmed,
	};
}

/** Pure: the capacity figures for these inputs. A pressure other than `normal` holds the next boot. */
export function capacityFigures(inputs: CapacityInputs): CapacityFigures {
	const { devices, slimmed, pressure } = inputs;
	const { budget, config } = inputs.basis;
	const costs = Object.fromEntries(CAPACITY_PLATFORMS.map((p) => [p, deviceCost(p, config)])) as Record<Platform, Cost>;
	const slimCosts = Object.fromEntries(
		CAPACITY_PLATFORMS.map((p) => [p, deviceCost(p, config, { slim: true })])
	) as Record<Platform, Cost>;
	const usage = Object.fromEntries(
		CAPACITY_PLATFORMS.map((p) => [p, usageOf(devices, p, costs[p], slimCosts[p], slimmed)])
	) as Record<Platform, PlatformUsage>;
	const used = hostUsage(devices, config, slimmed);
	const concurrent = Object.fromEntries(CAPACITY_PLATFORMS.map((p) => [p, maxConcurrent(p, budget, config)])) as Record<
		Platform,
		number
	>;
	const why = explain(fits(used, ZERO_COST, budget), used, budget);
	const held = pressure !== "unknown" && pressure !== "normal";
	return {
		costs,
		slimCosts,
		usage,
		used,
		concurrent,
		explain: why,
		blocked: nextBootBlock(used, slimCosts, costs, budget, held),
	};
}

/** `capacity --json` `.host`: total RAM in GB to one decimal. */
export function hostReport(host: HostFacts): {
	os: HostFacts["os"];
	totalMemGb: number;
	perfCores: number;
	effCores: number;
} {
	return {
		os: host.os,
		totalMemGb: Math.round((host.totalMem / 1024 ** 3) * 10) / 10,
		perfCores: host.perfCores,
		effCores: host.effCores,
	};
}

/** `capacity --json` `.budget`: memory rounded to whole MB, no unit cap = null (JSON has no Infinity). */
export function budgetReport(budget: Budget): { memMb: number; cpu: number; maxUnits: number | null } {
	return {
		memMb: Math.round(budget.memMb),
		cpu: budget.cpu,
		maxUnits: Number.isFinite(budget.maxUnits) ? budget.maxUnits : null,
	};
}

/** `capacity --json` `.usage.total`: memory rounded to whole MB. */
export function usageTotalReport(used: Cost): { memMb: number; units: number } {
	return { memMb: Math.round(used.memMb), units: used.cpu };
}
