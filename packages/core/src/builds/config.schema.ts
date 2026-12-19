/**
 * The zod schemas of `warden.config.*` and `app.json`. `config.ts` loads this module on its first parse, not at
 * import: zod is ~95 modules, and `warden run` / `dev` / `app` start without a config to parse (15-2).
 */

import { z } from "zod";
import { a11yAuditConfigSchema } from "../a11y/a11y.config";
import { e2eSuiteSchema, perfConfigSchema } from "../affected/affected.schema";
import { batchPresetSchema, RESERVED_PRESET_NAMES, reclaimSchema, slimConfigSchema } from "../batch/preset.schema";
import { conditionsConfigSchema } from "../conditions/conditions.config";
import { validateProfile } from "../sims/slim.profile";
import type { AppOption } from "./app-option.schema";
import { DEFAULT_EAS_PROFILE } from "./builds.defaults";

const perPlatform = z.object({ ios: z.string().min(1).optional(), android: z.string().min(1).optional() }).strict();

const fingerprintSchema = z
	.object({
		/** own fingerprint command (`{platform}` is substituted); stdout = JSON `{ hash }` or a bare hash */
		command: z.string().min(1).optional(),
		/** native: key = the native fingerprint; native+js: key also covers the `jsInputs` file contents (Release builds embed the JS) */
		include: z.enum(["native", "native+js"]).default("native"),
		/** globs (relative to the project root) of the JS sources that make up the bundle; git-tracked + untracked-not-ignored files only */
		jsInputs: z.array(z.string().min(1)).min(1).optional(),
	})
	.strict()
	.superRefine((fp, issue) => {
		if (fp.include === "native+js" && fp.jsInputs === undefined) {
			issue.addIssue({ code: "custom", message: 'include "native+js" needs jsInputs', path: ["jsInputs"] });
		}
		if (fp.include === "native" && fp.jsInputs !== undefined) {
			issue.addIssue({ code: "custom", message: 'jsInputs only apply to include "native+js"', path: ["jsInputs"] });
		}
	});

const easSchema = z
	.object({
		profile: z.string().min(1).default(DEFAULT_EAS_PROFILE),
		workflow: z.string().min(1).optional(),
		trigger: z.boolean().default(false),
	})
	.strict();

/** `false`: never consult eas-cli for this project / variant, even with an `eas.json` present */
const easOrOffSchema = z.union([easSchema, z.literal(false)]);

const buildSchema = perPlatform.extend({
	/** Xcode / Gradle configuration the local build produces; picks the default build command + where the artifact is searched */
	configuration: z.enum(["Debug", "Release"]).optional(),
	/** false = don't inject the shared compiler caches (ccache, Xcode compilation caching, Gradle build cache) into local builds */
	cache: z.boolean().optional(),
	/** false = don't opt iOS builds into React Native's precompiled core (RN 0.81-0.83 only; newer RN has it on by default) */
	prebuiltReactNative: z.boolean().optional(),
});

/** A named build of the project (`variants.<name>`): each key set here replaces the project's own. */
export const variantSchema = z
	.object({ fingerprint: fingerprintSchema.optional(), eas: easOrOffSchema.optional(), build: buildSchema.optional() })
	.strict();

/** One kind's overrides (`kinds.<kind>`): see `kinds.ts` for the built-in defaults they replace. */
const kindSchema = z
	.object({
		/** replaces the kind's built-in build command, per platform */
		build: perPlatform.optional(),
		/** env of the build and the JS bundle step; part of the JS key */
		env: z.record(z.string().min(1), z.string()).optional(),
		/** globs (`!` excludes) of the JS sources the JS key covers; default: every tracked file but ios/ android/ node_modules */
		jsInputs: z.array(z.string().min(1)).min(1).optional(),
	})
	.strict();

const kindsSchema = z.object({ dev: kindSchema, simulator: kindSchema, release: kindSchema }).partial().strict();

export const projectConfigSchema = z
	.object({
		name: z.string().min(1),
		/** project dir relative to the config file */
		root: z.string().min(1).default("."),
		bundleId: perPlatform,
		/** `expo` (expo start + a dev client) or bare `react-native`; default from the app's package.json */
		framework: z.enum(["expo", "react-native"]).optional(),
		fingerprint: fingerprintSchema.optional(),
		eas: easOrOffSchema.optional(),
		build: buildSchema.optional(),
		/** named builds (`dev`, `e2e`…) picked with `--variant` / `app.variant`; each replaces fingerprint / eas / build wholesale */
		variants: z.record(z.string().min(1), variantSchema).optional(),
		/** per-kind overrides of the built-in `dev` / `simulator` / `release` builds (`app.kind`, `--kind`) */
		kinds: kindsSchema.optional(),
		/** iOS-only project settings */
		ios: z
			.object({
				/** builds for a physical iPhone (`--physical`, `--udid <iPhone>`) */
				device: z
					.object({
						/** replaces the bundle id on a phone (the project's own may belong to another Apple team); also what specs see as `WARDEN_BUNDLE_ID` there */
						bundleIdentifier: z
							.string()
							.regex(/^[A-Za-z0-9][A-Za-z0-9.-]*$/, "a bundle id is letters, digits, dots and hyphens")
							.optional(),
					})
					.strict()
					.optional(),
				/** the machine-wide CocoaPods cache (`warden pods install`, local iOS builds) */
				pods: z
					.object({
						/** false = never restore or store pods for this project: every install is a real `pod install` (hooks with side effects) */
						cache: z.boolean().optional(),
						/** env names the Podfile or its `post_install` hooks read (`NAME_*` = a prefix): their values join the cache key */
						env: z
							.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*\*?$/, "an env name, or a prefix ending in *"))
							.optional(),
					})
					.strict()
					.optional(),
			})
			.strict()
			.optional(),
		/** extra (legacy) cache roots laid out as `<dir>/<hash>/*.app|*.apk`, imported on demand */
		cacheDirs: z.array(z.string().min(1)).optional(),
	})
	.strict();

/** Why an e2e suite's `app.variant` is unknown on its project (the only one when it names none), if it is. */
function unknownSuiteVariant(
	projects: readonly z.infer<typeof projectConfigSchema>[],
	suite: { project?: string | undefined; app?: AppOption | undefined }
): string | undefined {
	const variant = typeof suite.app === "object" ? suite.app.variant : undefined;
	if (variant === undefined) return undefined;
	const name = suite.project;
	const project = name === undefined && projects.length === 1 ? projects[0] : projects.find((p) => p.name === name);
	if (!project || project.variants?.[variant] !== undefined) return undefined;
	return `no variant "${variant}" on project ${project.name}`;
}

type ConfigIssues = { addIssue: (issue: { code: "custom"; message: string; path: Array<string | number> }) => void };

/** e2e suites: `project` must exist, and so must `app.variant` on it. */
function refineSuites(
	config: {
		projects?: z.infer<typeof projectConfigSchema>[] | undefined;
		e2e?: Record<string, { project?: string | undefined; app?: AppOption | undefined }> | undefined;
	},
	issue: ConfigIssues
): void {
	const names = new Set((config.projects ?? []).map((p) => p.name));
	for (const [name, suite] of Object.entries(config.e2e ?? {})) {
		if (suite.project !== undefined && !names.has(suite.project)) {
			issue.addIssue({
				code: "custom",
				message: `no project "${suite.project}" in projects[]`,
				path: ["e2e", name, "project"],
			});
		}
		const variant = unknownSuiteVariant(config.projects ?? [], suite);
		if (variant !== undefined)
			issue.addIssue({ code: "custom", message: variant, path: ["e2e", name, "app", "variant"] });
	}
}

/** top-level `slim`: the suite's schema plus a category / label check, since there is no suite refine to do it */
const topLevelSlimSchema = slimConfigSchema.superRefine((slim, issue) => {
	if (typeof slim !== "object") return;
	const checked = validateProfile({ except: slim.except ?? [], keep: slim.keep ?? [] });
	if (!checked.success) issue.addIssue({ code: "custom", message: checked.error });
});

export const wardenConfigSchema = z
	.object({
		projects: z.array(projectConfigSchema).min(1).optional(),
		/** named `warden batch` presets */
		batches: z.record(z.string().min(1), batchPresetSchema).optional(),
		/** named `warden affected` / `warden e2e` suites */
		e2e: z.record(z.string().min(1), e2eSuiteSchema).optional(),
		/** default for every `e2e` suite and `batches` preset that doesn't set `headless` */
		headless: z.boolean().optional(),
		/** iOS simulator daemon slimming for every device warden creates; `e2e` suites and `batches` presets override it */
		slim: topLevelSlimSchema.optional(),
		/** devices warden creates have a fingerprint / Face ID enrolled (own golden, own pool); `e2e` suites and `batches` presets override it */
		biometrics: z.boolean().optional(),
		/** iOS simulators: Keychain reads of access-controlled items prompt like a device (the Keychain ACL shim); `e2e` suites and `batches` presets override it */
		keychainAcl: z.boolean().optional(),
		/** what happens to a warden device's state when its lease ends (default `none`); `e2e` suites and `batches` presets override it, `WARDEN_RECLAIM` is the fallback below */
		reclaim: reclaimSchema.optional(),
		/** perf budgets every `e2e` suite starts from (a suite's own `perf.budgets` replace them per key) */
		perf: perfConfigSchema.optional(),
		/** device conditions every `e2e` suite starts from (a suite's own `conditions` replace them per area) */
		conditions: conditionsConfigSchema.optional(),
		/** accessibility audit settings every `e2e` suite starts from (a suite's own `a11y` keys replace them) */
		a11y: a11yAuditConfigSchema.optional(),
		/** Android emulator settings */
		android: z
			.object({
				/** false = claims cold-boot the AVD instead of warden's quick-boot snapshot (`WARDEN_ANDROID_SNAPSHOT` overrides) */
				snapshot: z.boolean().optional(),
			})
			.strict()
			.optional(),
		/** live device streaming (`warden view`, `warden __device-stream`) */
		stream: z
			.object({
				/** ICE policy: `auto` (default) adds Cloudflare's public STUN, `lan` makes no external call; `--ice` / `WARDEN_STREAM_ICE` override it */
				ice: z.enum(["auto", "lan"]).optional(),
			})
			.strict()
			.optional(),
		/** physical phones/tablets; `allow` limits what an id-less `--physical` claim may pick (`WARDEN_PHYSICAL_IDS` overrides) */
		physical: z
			.object({
				/** adb serials / CoreDevice UDIDs; naming a device with `--serial` / `--udid` still works for any device */
				allow: z.array(z.string().min(1)).optional(),
			})
			.strict()
			.optional(),
		/** physical iPhone settings (the signing of warden's on-device runner) */
		ios: z
			.object({
				/** Apple developer team id (10 characters) that signs the runner; `WARDEN_IOS_TEAM_ID` overrides it */
				teamId: z
					.string()
					.regex(/^[A-Z0-9]{10}$/, "a team id is 10 uppercase letters or digits")
					.optional(),
				/** bundle id of the runner app; default `nz.co.delacour.warden.runner.<team id, lower case>` */
				runnerBundleId: z
					.string()
					.regex(/^[A-Za-z0-9][A-Za-z0-9.-]*$/, "a bundle id is letters, digits, dots and hyphens")
					.optional(),
			})
			.strict()
			.optional(),
	})
	.strict()
	.superRefine((config, issue) => {
		if (config.projects === undefined && config.batches === undefined && config.e2e === undefined) {
			issue.addIssue({ code: "custom", message: "set projects, batches and/or e2e", path: [] });
		}
		const names = new Set((config.projects ?? []).map((p) => p.name));
		for (const [name, preset] of Object.entries(config.batches ?? {})) {
			if (RESERVED_PRESET_NAMES.includes(name)) {
				issue.addIssue({
					code: "custom",
					message: `"${name}" is a platform, pick another name`,
					path: ["batches", name],
				});
			}
			if (preset.project !== undefined && !names.has(preset.project)) {
				issue.addIssue({
					code: "custom",
					message: `no project "${preset.project}" in projects[]`,
					path: ["batches", name, "project"],
				});
			}
		}
		refineSuites(config, issue);
	});

/** The slice of an Expo `app.json` warden reads (name, bundle ids). */
export const appJsonSchema = z.object({
	expo: z
		.object({
			name: z.string().optional(),
			slug: z.string().optional(),
			ios: z.object({ bundleIdentifier: z.string().optional() }).optional(),
			android: z.object({ package: z.string().optional() }).optional(),
		})
		.optional(),
});
