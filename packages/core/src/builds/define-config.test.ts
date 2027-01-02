import { describe, expect, test } from "bun:test";
import type { z } from "zod";
import type { e2eSpecEntrySchema, e2eSuiteSchema, perfConfigSchema } from "../affected/affected.schema";
import type { batchPresetSchema } from "../batch/preset.schema";
import type { conditionsConfigSchema } from "../conditions/conditions.config";
import type { appOptionSchema } from "./app-option.schema";
import type { projectConfigSchema, wardenConfigSchema } from "./config.schema";
import {
	defineConfig,
	type WardenAppOption,
	type WardenBatchPreset,
	type WardenConditionsConfig,
	type WardenConfig,
	type WardenE2eSpecEntry,
	type WardenE2eSuite,
	type WardenPerfConfig,
	type WardenProject,
} from "./define-config";

/** Compile-time check: the hand-written, documented types accept exactly what the zod schemas accept. */
type Equals<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Assert<T extends true> = T;
export type Conformance = [
	Assert<Equals<WardenAppOption, z.input<typeof appOptionSchema>>>,
	Assert<Equals<WardenProject, z.input<typeof projectConfigSchema>>>,
	Assert<Equals<WardenBatchPreset, z.input<typeof batchPresetSchema>>>,
	Assert<Equals<WardenE2eSpecEntry, z.input<typeof e2eSpecEntrySchema>>>,
	Assert<Equals<WardenPerfConfig, z.input<typeof perfConfigSchema>>>,
	Assert<Equals<WardenConditionsConfig, z.input<typeof conditionsConfigSchema>>>,
	Assert<Equals<WardenE2eSuite, z.input<typeof e2eSuiteSchema>>>,
	Assert<Equals<WardenConfig, z.input<typeof wardenConfigSchema>>>,
];

/**
 * `Equals` alone misses an optional key that only one side has: both directions still assign. So the key sets are
 * compared too, for each config shape and for the nested objects a user writes by hand.
 */
type SameKeys<A, B> = Equals<keyof A, keyof B>;
type SchemaProject = z.input<typeof projectConfigSchema>;
type SchemaConfig = z.input<typeof wardenConfigSchema>;
export type KeyConformance = [
	Assert<SameKeys<WardenProject, SchemaProject>>,
	Assert<SameKeys<NonNullable<WardenProject["build"]>, NonNullable<SchemaProject["build"]>>>,
	Assert<SameKeys<WardenBatchPreset, z.input<typeof batchPresetSchema>>>,
	Assert<SameKeys<WardenPerfConfig, z.input<typeof perfConfigSchema>>>,
	Assert<SameKeys<WardenConditionsConfig, z.input<typeof conditionsConfigSchema>>>,
	Assert<SameKeys<WardenE2eSuite, z.input<typeof e2eSuiteSchema>>>,
	Assert<
		SameKeys<
			NonNullable<WardenE2eSuite["devices"]>[number],
			NonNullable<z.input<typeof e2eSuiteSchema>["devices"]>[number]
		>
	>,
	Assert<SameKeys<WardenConfig, SchemaConfig>>,
];

describe("defineConfig", () => {
	test("returns an object config unchanged", () => {
		const config = { projects: [{ name: "app", bundleId: { ios: "com.x.app" } }] };
		expect(defineConfig(config)).toBe(config);
	});

	test("returns a config function unchanged", () => {
		const fn = ({ env }: { env: Record<string, string | undefined> }) => ({
			projects: [{ name: "app", bundleId: { ios: env.BUNDLE_ID ?? "com.x.app" } }],
		});
		expect(defineConfig(fn)).toBe(fn);
	});
});
