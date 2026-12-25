# Native Android fixture

A one-screen app in plain Android views (Java; no React Native, no Compose, no native libraries), used to check that `warden ui` can drive a native app and which selectors match its views.

## Build

```bash
bun packages/e2e/native/android/scripts/fixtures/build-native-app.ts   # from the repo root -> packages/e2e/native/android/dist-fixture/native-fixture.apk
```

No Gradle, no network. Needs an Android SDK (`ANDROID_HOME`: build-tools with `aapt2`, `d8`, `zipalign`, `apksigner`, and a `platforms/android-30+`) and a JDK. The APK is debuggable and signed with a key generated for the build; neither is committed. Intermediates go to a new `warden-native-fixture-*` directory under the system temp dir on each build.

The package is `nz.co.warden.fixture.nativeapp` (`native` alone is a Java keyword). The launcher activity is `.MainActivity`.

## Views

| View | `android:id` | `contentDescription` | Text |
|---|---|---|---|
| `TextView` | `native_count` | `Counter value` | `count 0` |
| `Button` | `native_increment` | `Increment counter` | `Add one` |
| `EditText` | `native_input` | `Message field` | hint `Type here` |
| `TextView` | `native_echo` | `Echoed message` | `echo:` then what was typed |

## Selectors, from the code

`packages/e2e/src/driver/android/uiautomator.ts`: `id` is `resource-id` without `<pkg>:id/`; `label` is `content-desc`. Both Android snapshot paths (`warden-uiad` and the `uiautomator dump` fallback) build elements from these same attributes. `screen/nodes.ts`: the accessible name is `content-desc`, else the text. `screen/selector.ts`: `id=` is exact, `label=` / `text=` / `value=` are case-insensitive substrings.

| Selector | Expected | Why |
|---|---|---|
| `id=native_increment` | matches | stripped resource-id |
| `id=nz.co.warden.fixture.nativeapp:id/native_increment` | no match | the prefix is stripped before comparing |
| `label="Increment counter"` | matches | content-desc is the name |
| `label="Add one"` | no match | the name is content-desc, not the text |
| `text="Add one"` | matches | `text=` looks at content-desc, text and value |
| `text="Increment counter"` | matches | same |
| `role=button label=increment` | matches | `Button` is `button` |
| `id=native_count text="count 1"` | matches after one press | how to read the counter |
| `get id=native_count text` | prints `Counter value`, not `count 1` | `get text` is the name first |
| `get id=native_input value` | prints the typed text | inputs carry their text as `value` |

None of these has been confirmed on a device yet.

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
