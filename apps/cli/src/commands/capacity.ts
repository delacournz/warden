import type { CapacityReason } from "@delacour/warden-core/claim-errors";
import type { Platform } from "@delacour/warden-core/types";
import { warmEnabled } from "@delacour/warden-core/warm-pool";
import {
	budgetReport,
	CAPACITY_PLATFORMS,
	capacityFigures,
	hostReport,
	readCapacityInputs,
	usageTotalReport,
} from "../capacity-deps";
import { CAPACITY_OPT_IN_NOTE } from "../capacity-switch";
import { resolveOwner } from "../claim-flags";
import { defineCommand } from "../command";
import type { CommandContext } from "../context";
import { emit, table } from "../output";
import { readWarmPlan } from "../warm-pool";

const MB_PER_GB = 1024;

/** `blocked   ios cpu-budget · android cpu-budget` for the platforms whose next boot would not fit. */
function blockedLine(blocked: Record<Platform, CapacityReason | null>): string[] {
	const parts = CAPACITY_PLATFORMS.flatMap((p) => (blocked[p] === null ? [] : [`${p} ${blocked[p]}`]));
	return parts.length === 0 ? [] : [`blocked   ${parts.join(" · ")}`];
}

/** `warden capacity`: what the machine can run, what is running, and why a claim would queue. */
async function capacity(ctx: CommandContext, json: boolean): Promise<number> {
	const owner = resolveOwner(ctx);
	const inputs = await readCapacityInputs(ctx, owner);
	const { enforced } = inputs;
	const { host, budget, config } = inputs.basis;
	const { costs, slimCosts, usage, used, concurrent, explain: why, blocked } = capacityFigures(inputs);
	const cpuLimit = Math.min(budget.cpu, budget.maxUnits);

	const warmOn = warmEnabled(ctx.env);
	const warmPlan = warmOn ? await readWarmPlan(ctx, owner) : undefined;
	const warmRows = (warmPlan?.rows ?? []).map(({ platform, profile, target, actual, peak }) => ({
		platform,
		profile,
		target,
		actual,
		peak,
	}));

	const data = {
		enforced,
		/** same as `enforced`; kept for scripts written before limits became opt-in */
		enabled: enforced,
		warm: { enabled: warmOn, rows: warmRows },
		host: hostReport(host),
		budget: budgetReport(budget),
		config,
		cost: costs,
		slimCost: { ios: slimCosts.ios },
		usage: { total: usageTotalReport(used), ...usage },
		maxConcurrent: concurrent,
		pressure: inputs.pressure,
		explain: why,
		blocked,
	};

	const { color } = ctx.ui;
	const rows = CAPACITY_PLATFORMS.map((p) => [
		p,
		`${usage[p].booted} (${usage[p].warden} warden, ${usage[p].foreign} foreign)`,
		`${costs[p].memMb} MB${p === "ios" ? ` (slim ${slimCosts.ios.memMb} MB)` : ""} / ${costs[p].cpu} cpu`,
		String(concurrent[p]),
	]);
	const text = [
		`host      ${host.os} · ${data.host.totalMemGb} GB · ${host.perfCores} perf + ${host.effCores} eff cores`,
		`budget    ${Math.round(budget.memMb / MB_PER_GB)} GB · ${cpuLimit.toFixed(1)} cpu units${enforced ? color.dim("  (limits enforced)") : color.yellow(`  (limits not enforced: claims boot at once; ${CAPACITY_OPT_IN_NOTE})`)}`,
		`usage     ${used.cpu.toFixed(1)} units · ${Math.round(used.memMb)} MB booted`,
		`pressure  ${data.pressure}`,
		...(warmOn
			? [
					warmRows.length === 0
						? "warm      on · no demand in the last 24 h"
						: `warm      on · ${warmRows.map((r) => `${r.platform}/${r.profile} ${r.actual}/${r.target}`).join(", ")} (booted/target)`,
				]
			: []),
		...blockedLine(data.blocked),
		"",
		table(ctx, ["PLATFORM", "BOOTED", "COST/DEVICE", "MAX ALONE"], rows),
		"",
		why,
	].join("\n");
	emit(ctx, json, data, text, { scope: "capacity", detail: enforced ? "enforced" : "not enforced" });
	return 0;
}

export const capacityCommand = defineCommand({
	name: "capacity",
	group: "Lease",
	summary: "machine capacity: budget, booted devices (foreign too), per-device cost, memory pressure",
	register: (cmd, ctx, done) => {
		cmd
			.option("--json", "machine-readable output")
			.action(async (opts) => done(await capacity(ctx, opts.json === true)));
	},
});
