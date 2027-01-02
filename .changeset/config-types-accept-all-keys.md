---
"@delacour/warden": patch
---

- A typed `warden.config.ts` accepts `stream.ice`, `build.prebuiltReactNative` and `physical` on an e2e suite or device leg. They already worked at runtime, but `defineConfig` and `satisfies WardenConfig` reported a type error.
