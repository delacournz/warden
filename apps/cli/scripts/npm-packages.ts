#!/usr/bin/env bun
/**
 * Stage the npm packages from `build:release` output (run that first):
 *   dist/npm/warden-<target>/  → @delacour/warden-<target>: package.json + bin/warden (the compiled binary)
 *   dist/npm/warden/           → @delacour/warden: package.json + bin/warden.mjs (node shim) + README.md
 *                                + config/index.{mjs,d.ts} (`@delacour/warden/config`: defineConfig + types)
 *                                + expo-build-cache/index.{js,d.ts} (`@delacour/warden/expo-build-cache`: Expo build cache provider)
 * darwin-arm64 also gets the simulator helper (`bin/{warden-simd, Resources/, *.framework, manifest.json}`) copied from
 * `packages/e2e/native/dist` (override: `WARDEN_E2E_NATIVE_DIST`) when it is built; `--require-helper` (release) makes
 * a missing helper an error.
 *   dist/npm/warden-e2e/       → @delacour/warden-e2e: package.json + index.mjs/preload.mjs (+ chunk) + index.d.ts/preload.d.ts
 *                                + types/ (the spec API for `warden e2e`, bundled from packages/e2e; lock-step with warden)
 *   dist/npm/server.json       → the MCP Registry entry for `warden mcp` at this version (`mcp-publisher publish`)
 *   dist/warden-atf-<sha8>.jar → release asset: the Android audit jar, downloaded by @delacour/warden-e2e on first use
 *   dist/warden-passkeys-<sha8>.apk → release asset: the Android virtual authenticator's provider app, same way
 *                                (kept out of the npm bundle: an inlined base64 zip held each release in npm's review)
 * Every package also gets the repo-root LICENSE and `homepage` (the website, from apps/cli/package.json; e2e → its docs).
 * Repository / bugs links are added only with
 * `--repo-links` or `WARDEN_NPM_REPO_LINKS=1` (the release workflow sets it once the repo is public).
 * Publishing is the release workflow's job: platform packages first, then @delacour/warden, then @delacour/warden-e2e.
 */
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ATF_DEX } from "@delacour/warden-e2e/driver/android/atf-dex.generated";
import { atfAssetName, WORKSPACE_ATF_JAR } from "@delacour/warden-e2e/driver/android/atf-jar";
import { passkeysApkAssetName, WORKSPACE_PASSKEYS_APK } from "@delacour/warden-e2e/driver/android/passkeys-apk";
import { PASSKEYS_APK } from "@delacour/warden-e2e/driver/android/passkeys-apk.generated";
import cliPackage from "../package.json" with { type: "json" };
import { buildConfigEntry } from "../src/npm/config-entry";
import { stageE2e } from "../src/npm/e2e-stage";
import { buildExpoBuildCache } from "../src/npm/expo-build-cache-entry";
import { HELPER_TARGET, type StagedHelper } from "../src/npm/helper";
import { stageHelper } from "../src/npm/helper-stage";
import {
	BIN_DIR,
	BINARY_PATH,
	LICENSE_FILE,
	mainManifest,
	mcpServerJson,
	type PackageMeta,
	platformManifest,
	SHIM_PATH,
} from "../src/npm/manifests";
import { RELEASE_TARGETS } from "../src/npm/platforms";
import { DEFAULT_RELEASE_REPO } from "../src/update/release";

const cliRoot = resolve(import.meta.dir, "..");
const dist = join(cliRoot, "dist");
const out = join(dist, "npm");
const repoRoot = resolve(cliRoot, "..", "..");
const { values } = parseArgs({
	options: { "repo-links": { type: "boolean", default: false }, "require-helper": { type: "boolean", default: false } },
	strict: true,
});
const helperDist = process.env.WARDEN_E2E_NATIVE_DIST || join(repoRoot, "packages", "e2e", "native", "dist");
const repoLinks = values["repo-links"] || process.env.WARDEN_NPM_REPO_LINKS === "1";
const meta: PackageMeta = {
	version: cliPackage.version,
	description: cliPackage.description,
	license: cliPackage.license,
	homepage: cliPackage.homepage,
	...(repoLinks ? { repository: DEFAULT_RELEASE_REPO } : {}),
};

function writeJson(path: string, value: unknown): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

const missing = RELEASE_TARGETS.filter((target) => !existsSync(join(dist, `warden-${target}`)));
if (missing.length > 0) {
	throw new Error(`missing ${missing.map((t) => `dist/warden-${t}`).join(", ")} — run \`bun run build:release\` first`);
}
rmSync(out, { recursive: true, force: true });

for (const target of RELEASE_TARGETS) {
	const dir = join(out, `warden-${target}`);
	let helper: StagedHelper | undefined;
	if (target === HELPER_TARGET) {
		const staged = stageHelper({ distDir: helperDist, binDir: join(dir, BIN_DIR), required: values["require-helper"] });
		if (!staged.success) throw new Error(staged.error);
		helper = staged.data;
	}
	writeJson(join(dir, "package.json"), platformManifest(target, meta, helper));
	const binary = join(dir, BINARY_PATH);
	mkdirSync(dirname(binary), { recursive: true });
	copyFileSync(join(dist, `warden-${target}`), binary);
	chmodSync(binary, 0o755);
	copyFileSync(join(repoRoot, LICENSE_FILE), join(dir, LICENSE_FILE));
	console.log(`staged dist/npm/warden-${target}${helper ? ` (+ warden-simd ${helper.version})` : ""}`);
}

const main = join(out, "warden");
writeJson(join(main, "package.json"), mainManifest(meta));
// The MCP Registry entry for this version; published with `mcp-publisher publish` once the package is on npm.
writeJson(join(out, "server.json"), mcpServerJson(meta));
const shim = await Bun.build({
	entrypoints: [join(cliRoot, "src", "npm", "shim-main.ts")],
	target: "node",
	format: "esm",
});
const [bundle] = shim.outputs;
if (!shim.success || !bundle) throw new Error(`shim bundle failed:\n${shim.logs.join("\n")}`);
const code = await bundle.text();
const shimPath = join(main, SHIM_PATH);
mkdirSync(dirname(shimPath), { recursive: true });
writeFileSync(shimPath, code.startsWith("#!") ? code : `#!/usr/bin/env node\n${code}`);
chmodSync(shimPath, 0o755);
const configEntry = await buildConfigEntry(main);
if (!configEntry.success) throw new Error(configEntry.error);
const expoBuildCache = await buildExpoBuildCache(main);
if (!expoBuildCache.success) throw new Error(expoBuildCache.error);
copyFileSync(join(repoRoot, "README.md"), join(main, "README.md"));
copyFileSync(join(repoRoot, LICENSE_FILE), join(main, LICENSE_FILE));
console.log("staged dist/npm/warden");

const e2e = await stageE2e({ repoRoot, outDir: join(out, "warden-e2e"), meta });
if (!e2e.success) throw new Error(e2e.error);
console.log("staged dist/npm/warden-e2e");

const atfJar = readFileSync(WORKSPACE_ATF_JAR);
const atfSha = createHash("sha256").update(atfJar).digest("hex");
if (atfSha !== ATF_DEX.jarSha256) {
	throw new Error(`${WORKSPACE_ATF_JAR}: sha256 ${atfSha} is not ATF_DEX.jarSha256 — run \`android:emit-atf\``);
}
writeFileSync(join(dist, atfAssetName(ATF_DEX)), atfJar);
console.log(`staged dist/${atfAssetName(ATF_DEX)} (release asset)`);

const passkeysApk = readFileSync(WORKSPACE_PASSKEYS_APK);
const passkeysSha = createHash("sha256").update(passkeysApk).digest("hex");
if (passkeysSha !== PASSKEYS_APK.apkSha256) {
	throw new Error(
		`${WORKSPACE_PASSKEYS_APK}: sha256 ${passkeysSha} is not PASSKEYS_APK.apkSha256 — run \`android:emit-passkeys\``
	);
}
writeFileSync(join(dist, passkeysApkAssetName(PASSKEYS_APK)), passkeysApk);
console.log(`staged dist/${passkeysApkAssetName(PASSKEYS_APK)} (release asset)`);

console.log(
	`npm ${meta.version}: ${RELEASE_TARGETS.length} platform packages + @delacour/warden + @delacour/warden-e2e${repoLinks ? "" : " (no repo links)"}`
);
