# Native projects (SwiftUI / Xcode, Kotlin / Gradle, Flutter, CI artifacts)

**Read this when** the app is SwiftUI / Xcode, Kotlin / Gradle, Flutter or a CI-built `.app` / `.apk`.

**Contents:** Install a built app · Project config · Build, cache, run · Does not apply · Selectors

No Expo, no React Native, no JS. warden leases the device, installs the build, drives it (`warden ui`) and runs specs.

| You have | Route |
|---|---|
| a built `.app` / `.apk`, want it on a device now | [Install it](#install-a-built-app) (no config) |
| a repo, want builds cached by source and `warden e2e` | [Project config](#project-config) |

## Install a built app

```bash
CLAIM=$(mktemp)
warden claim ios --json > "$CLAIM"                           # android: `claim android`
U=$(jq -r '.leases[0].udid' "$CLAIM")                        # android: same field (it holds the serial)
warden app install build/MyApp.app --udid $U --json           # or --lease <leaseId> (a host's device too)
warden ui open com.example.myapp --udid $U
warden ui snapshot -i --udid $U
warden ui close --release --udid $U
```

- Claim into a file, not inside `$(…)`: some shells give that claim to a throwaway subshell and the next command is refused.
- Exactly one of `--udid` / `--lease`; there is no launch flag (`ui open` launches). `warden app ensure [ios|android] --artifact <path>` is the same command.
- `--json`: `{ schemaVersion, appPath, platform, bundleId?, leaseId, deviceId, installed, host?, hostPath? }`. Android `bundleId` needs `aapt2` (Android SDK).

| Refused | Fix |
|---|---|
| `.ipa` / `.aab` | pass the `.app` directory or an `.apk` |
| `.app` built for `iphoneos`, target is a simulator (or the reverse) | `xcodebuild -sdk iphonesimulator` (`-sdk iphoneos`, signed, for an iPhone) |
| `abi_mismatch` (APK's `lib/<abi>/` misses the device's) | build that ABI into the APK |
| `device_not_leased:` / `device_foreign:` (exit 2) | claim the device first |
| `differently-signed copy … is installed` | uninstall it yourself on your leased device |

## Project config

`warden.config.ts` at the project root. A native repo has no `node_modules`: export a plain object, no imports. Do not run `warden init` (Expo only).

- `fingerprint.command` and `build.<platform>` are required in practice: `framework` has no native value (leave it out), so both defaults are Expo's.
- The fingerprint command runs in the project root on every resolve. Stdout is a bare hex hash or `{"hash":"…"}` (`shasum` prints `<hash>  -`: `cut` it). List every input of the build and no build output: a missed input installs a stale build.
- **There is no artifact path key.** The build command must leave the app where warden looks, under the project root:

| Platform | warden finds | With `build.configuration` |
|---|---|---|
| iOS | `ios/build/Build/Products/<Config>-iphonesimulator/*.app` (pass `-derivedDataPath ios/build`) | `Debug` (default) / `Release` |
| Android | `android/app/build/outputs/apk/**/<config>/*.apk` | same |

Gitignore both (`ios/build/`, `android/app/build/`) and Xcode's per-user state (`xcuserdata/`): the example fingerprints hash untracked files that git does not ignore.

### SwiftUI / Xcode

```ts
// warden.config.ts
export default {
	projects: [
		{
			name: "ios-app",
			bundleId: { ios: "com.example.myapp" },
			fingerprint: {
				command:
					"git ls-files -z -co --exclude-standard -- MyApp MyApp.xcodeproj | xargs -0 shasum -a 256 | shasum -a 256 | cut -d' ' -f1",
			},
			build: {
				ios: "xcodebuild -project MyApp.xcodeproj -scheme MyApp -configuration Debug -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' -derivedDataPath ios/build build",
			},
			variants: { native: {} },
		},
	],
	e2e: {
		smoke: { project: "ios-app", specsDir: "e2e", platform: "ios", app: { variant: "native" } },
	},
};
```

A workspace: `-workspace MyApp.xcworkspace`. Add local packages and `.xcconfig` files to the fingerprint paths.

### Kotlin / Gradle

A root-level Gradle project writes to `app/build/`, so the command copies the APK to where warden looks (a project already under `android/` needs no copy):

```ts
// warden.config.ts
export default {
	projects: [
		{
			name: "android-app",
			bundleId: { android: "com.example.myapp" },
			fingerprint: {
				command:
					"git ls-files -z -co --exclude-standard -- app '*.gradle' '*.gradle.kts' gradle.properties gradle | xargs -0 shasum -a 256 | shasum -a 256 | cut -d' ' -f1",
			},
			build: {
				android:
					"./gradlew :app:assembleDebug && mkdir -p android/app/build/outputs/apk/debug && cp app/build/outputs/apk/debug/app-debug.apk android/app/build/outputs/apk/debug/",
			},
			variants: { native: {} },
		},
	],
	e2e: {
		smoke: { project: "android-app", specsDir: "e2e", platform: "android", app: { variant: "native" } },
	},
};
```

Add every other module's directory to the fingerprint paths.

### Flutter

Same pattern: `flutter build …`, then copy the output into the directory above (`rm -rf` the old `.app` there first). warden does not search Flutter's `build/`. Not yet validated: use [Install a built app](#install-a-built-app) if it fails.

## Build, cache, run

```bash
warden app fingerprint ios --json                      # { "fingerprints": { "ios": "<fp>" } }
warden app ensure ios --udid $U --json                 # installed → cache → local build; --no-install only fills the cache
warden ui open com.example.myapp --udid $U             # `ui open` alone installs nothing
warden builds import CI/MyApp.app --hash <fp>          # a CI artifact as this fingerprint's build; `app ensure` / `e2e` then use it
warden e2e smoke --build-only                          # no device
warden e2e smoke                                       # --no-build: fail instead of building
```

- **The suite's `app` must be `{ variant: "native" }`** (with `variants: { native: {} }`). `app: true` picks the `simulator` kind, which bundles JS and fails with `repack: no entry file`.
- Specs need no `package.json`: the installed `warden` supplies `@delacour/warden-e2e`.
- A spec with no `paths` / `entries` runs on every change, so native sources never skip it.
- A live spec run on a native app is not yet validated; build, cache and spec selection are.

## Does not apply

| Not for native | Why |
|---|---|
| `warden dev` | Metro + Expo dev client. **It does not refuse a repo without `package.json`**: it claims a device and installs before it can fail |
| `warden repack`, `--kind simulator` | swaps a JS bundle into the app |
| `--kind dev` / `release`, `e2e --dev`, suite `metro`, `ui open --metro` | kind builds ignore `build.<platform>` and run Expo's command; `dev` starts Metro |
| `ui eval`, `tree`, `route`, `logs`, `exceptions`, `network log`, `reload`, `logpoint`, `devtools` | need Metro: `devtools_unavailable` (exit 3) |
| `warden init` | needs `app.json` / `app.config.*` |
| `e2e` on a physical iPhone | a variant is a simulator build. Use `app install` with a signed `iphoneos` `.app` and `warden ui` |

## Selectors

| Native view | Selector | Status |
|---|---|---|
| SwiftUI `.accessibilityIdentifier("home-title")`, UIKit `accessibilityIdentifier` | `id=home-title` | validated: SwiftUI app, `ui press id=…` on a host's simulator |
| Android View `android:id="@+id/home_title"` (resource-id, package prefix dropped) | `id=home_title` (never `id=<package>:id/home_title`: 0 matches) | validated: plain View app, emulator here and on a host |
| Android `contentDescription` | `label=` (substring, any case; `label=/^Increment counter$/` for exact), `text=` (also matches the visible text) | validated, same run |
| Android visible text of a view that has a `contentDescription` | `text=Add one`; `label=Add one` does not match | validated, same run |
| Jetpack Compose `testTag` (with `testTagsAsResourceId`) | `id=` | not yet validated |
| Flutter `Semantics` | — | not yet validated |

Android: a view with a `contentDescription` shows that as its name in `snapshot` and `ui get <sel> text` prints it, not the visible text (a counter labelled `Counter value` reads `Counter value`, not `count 2`). To read or wait on changing text, match it (`ui wait text "count 2"`, `ui wait 'id=native_count text=count 2'`), or leave `contentDescription` off views whose text you assert. `ui get <sel> value` reads what a text field holds.

`warden ui snapshot -i` shows what each view exposes. Grammar: ui.md "Selector grammar". Specs: `screen.getByTestId("home-title")`.
