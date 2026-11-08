---
"@delacour/warden": minor
"@delacour/warden-e2e": minor
---

- Suites: new `hosts` key sends real hostnames (or globs like `*.example.com`) to a local `host:port` through the lease's shaping proxy, so an app keeps its production URL while a local fake answers. `{port}` / `$WARDEN_PORT_<i>` in a value are the suite's leased ports. Plain HTTP and `CONNECT` tunnels are both redirected; a tunnel is passed through as bytes, so an `https://` host needs a TLS-serving target.
- Setting `hosts` routes the device through the proxy even with no network condition or fault: an iOS app is launched with the injected library, and Android's system `http_proxy` points at the proxy.
