/**
 * `bun scripts/host-matrix/dev-client.ts <fingerprint>`, in `apps/example`: build the Debug dev client the `app-dev`
 * cell pushes and file it in warden's cache under the dev kind. A plain `xcodebuild` for any simulator: the dev kind's
 * own command (`expo run:ios`) boots a simulator and builds beside it, and on a 3-core 7 GB runner that build was not
 * done after 37 minutes. Here rather than in the app's config, so people's builds (a phone's included) stay as they are.
 */
const BUILD = [
	"bunx expo prebuild --platform ios --clean --no-install",
	"pod install --project-directory=ios",
	"cd ios",
	'ws="$(ls -d *.xcworkspace | head -n 1)"',
	[
		`RCT_NO_LAUNCH_PACKAGER=1 SKIP_BUNDLING=1 xcodebuild -workspace "$ws" -scheme "\${ws%.xcworkspace}"`,
		'-configuration Debug -sdk iphonesimulator -destination "generic/platform=iOS Simulator" -derivedDataPath build',
		'ARCHS="$(uname -m)" ONLY_ACTIVE_ARCH=NO COMPILER_INDEX_STORE_ENABLE=NO COCOAPODS_PARALLEL_CODE_SIGN=true build',
	].join(" "),
	'warden builds import build/Build/Products/Debug-iphonesimulator/*.app --kind dev --hash "$1"',
].join(" && ");

export function devClientArgv(fingerprint: string): string[] {
	return ["sh", "-c", BUILD, "dev-client", fingerprint];
}

if (import.meta.main) {
	const [fingerprint] = process.argv.slice(2);
	if (!fingerprint) {
		console.error("usage: dev-client.ts <fingerprint>");
		process.exit(2);
	}
	const build = Bun.spawn(devClientArgv(fingerprint), {
		env: { ...process.env, EXPO_NO_TELEMETRY: "1" },
		stdio: ["ignore", "inherit", "inherit"],
	});
	process.exit(await build.exited);
}
