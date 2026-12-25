# Native Android fixture

A one-screen app in plain Android views (Java; no React Native, no Compose, no native libraries), used to check that `warden ui` can drive a native app and which selectors match its views.

## Build

```bash
bun packages/e2e/native/android/scripts/fixtures/build-native-app.ts   # from the repo root -> packages/e2e/native/android/dist-fixture/native-fixture.apk
```

No Gradle, no network. Needs an Android SDK (`ANDROID_HOME`: build-tools with `aapt2`, `d8`, `zipalign`, `apksigner`, and a `platforms/android-30+`) and a JDK (`JAVA_HOME`, else `java`, `javac` and `keytool` on `PATH`). The APK is debuggable and signed with a key generated for the build; neither is committed. Intermediates go to a new `warden-native-fixture-*` directory under the system temp dir on each build.

The package is `nz.co.warden.fixture.nativeapp` (`native` alone is a Java keyword). The launcher activity is `.MainActivity`.

## Views

| View | `android:id` | `contentDescription` | Text |
|---|---|---|---|
| `TextView` | `native_count` | `Counter value` | `count 0` |
| `Button` | `native_increment` | `Increment counter` | `Add one` |
| `EditText` | `native_input` | `Message field` | hint `Type here` |
| `TextView` | `native_echo` | `Echoed message` | `echo:` then what was typed |

## Selectors

Confirmed on 2026-12-25 with warden `0.22.0-alpha.20261225155616` (built from `develop` 623085d) on emulator `warden-pixel-10-1`, with the run below: once on a local device (`--udid`) and once through a loopback warden host (`claim android --host`, `app install --lease`), with identical results.

| Selector | Result | Why |
|---|---|---|
| `id=native_increment` | matches | `id` is the bare `resource-id` name, compared exactly |
| `id=nz.co.warden.fixture.nativeapp:id/native_increment` | matches nothing | the `<package>:id/` prefix is stripped before comparing |
| `label="Increment counter"` | matches | `label=` is a case-insensitive substring of the `contentDescription` |
| `label="Add one"` | matches nothing | with a description set, `label=` does not see the visible text |
| `text="Add one"` | matches | `text=` matches the visible text |
| `text="Increment counter"` | matches | and the description |
| `role=button label=increment` | matches | `Button` is `button` |
| `id=native_count text="count 1"` | matches after one press | how to read the counter |
| `get id=native_count text` | prints `Counter value` | `ui get <sel> text` prints the `contentDescription` when one is set, not the visible text |
| `get id=native_input value` | prints `hello` after the fill | inputs carry their text as `value` |

The mapping is in `packages/e2e/src/driver/android/uiautomator.ts` and the matching in `packages/e2e/src/screen/selector.ts`.

Not run: a `*.e2e.ts` spec against this app, a Compose app, the build on Linux.

## Device run

From the repo root. `claim --json` names an Android emulator's serial `udid`.

```bash
APK=packages/e2e/native/android/dist-fixture/native-fixture.apk
U=$(warden claim android --json | jq -r '.leases[0].udid')
warden app install "$APK" --udid "$U" --json
warden ui open nz.co.warden.fixture.nativeapp --udid "$U"
warden ui wait id=native_count --timeout 15000 --udid "$U"
warden ui snapshot -i --udid "$U"
warden ui get id=native_count text --udid "$U"
warden ui press id=native_increment --udid "$U"
warden ui wait 'id=native_count text=count 1' --udid "$U"
warden ui press 'label=Increment counter' --udid "$U"
warden ui wait text "count 2" --udid "$U"
warden ui fill id=native_input hello --udid "$U"
warden ui get id=native_input value --udid "$U"
warden ui wait text "echo: hello" --udid "$U"
for s in 'id=nz.co.warden.fixture.nativeapp:id/native_increment' 'label=Add one' 'text=Add one' 'text=Increment counter' 'role=button label=increment' 'id=native_echo'; do
  echo "$s: $(warden ui get "$s" count --udid "$U")"
done
warden ui close --release --udid "$U"
```

Expected counts from the loop: `0 0 1 1 1 1`.
