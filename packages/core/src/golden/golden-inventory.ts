import { type AsyncResult, ok } from "@delacour/warden-types/result";
import { profileSlug } from "../allocate";
import {
	IOS_TIMEOUTS,
	parseSimctlDeviceTypes,
	parseSimctlRuntimes,
	resolveCreateTarget,
	type SimRuntime,
} from "../providers/ios";
import { goldenKey, goldenName } from "./golden";
import { allSims, type GoldenDeps, goldenProfile, readGoldenTarget, simctl } from "./ios-golden";

/** A model a golden can be built of here: its profile, Apple's name for it and the iOS it would get. */
export type GoldenModel = { profile: string; name: string; os: string };
/** `created`: the profiles whose golden a claim would clone now, so not a half-built or an outdated one. */
export type GoldenInventory = { models: GoldenModel[]; created: string[] };

const PHONE_OR_TABLET = /^(iPhone|iPad)\b/;

async function readModels(deps: GoldenDeps): AsyncResult<GoldenModel[]> {
	const [typesOut, runtimesOut] = await Promise.all([
		simctl(deps, ["list", "devicetypes", "-j"], IOS_TIMEOUTS.listMs),
		simctl(deps, ["list", "runtimes", "-j"], IOS_TIMEOUTS.listMs),
	]);
	if (!typesOut.success) return typesOut;
	if (!runtimesOut.success) return runtimesOut;
	const types = parseSimctlDeviceTypes(typesOut.data);
	if (!types.success) return types;
	const runtimes = parseSimctlRuntimes(runtimesOut.data);
	if (!runtimes.success) return runtimes;
	const iosFor = (profile: string): SimRuntime | undefined => {
		const target = resolveCreateTarget(types.data, runtimes.data, profile, undefined);
		return target.success ? target.data.runtime : undefined;
	};
	return ok(
		types.data.flatMap(({ name }) => {
			const profile = profileSlug(name);
			const runtime = PHONE_OR_TABLET.test(name) ? iosFor(profile) : undefined;
			return runtime ? [{ profile, name, os: runtime.version }] : [];
		})
	);
}

/** What goldens this machine has and can build. Reads only: it takes no lock and deletes nothing. */
export async function readGoldenInventory(deps: GoldenDeps): AsyncResult<GoldenInventory> {
	const [models, sims] = await Promise.all([readModels(deps), allSims(deps)]);
	if (!models.success) return models;
	if (!sims.success) return sims;
	const names = new Set(sims.data.filter((sim) => sim.isAvailable).map((sim) => sim.name));
	const profiles = new Set([...names].flatMap((name) => goldenProfile(name) ?? []));
	const created: string[] = [];
	for (const { profile } of models.data) {
		if (!profiles.has(profile)) continue;
		const target = await readGoldenTarget(deps, profile);
		if (!target.success) return target;
		if (names.has(goldenName(profile, goldenKey(target.data)))) created.push(profile);
	}
	return ok({ models: models.data, created });
}
