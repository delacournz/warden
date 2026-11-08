---
"@delacour/warden": minor
"@delacour/warden-e2e": minor
---

- New `warden ca path | pin | ensure | rotate`: a machine-wide CA under `<warden home>/ca` (key 0600) that signs the certificates the lease proxy presents. `pin` prints the base64 SHA-256 of its DER SubjectPublicKeyInfo for apps that pin.
- Suite `hosts` values can be `{ to, tls: "terminate" | "passthrough" }`. A `CONNECT` to a remapped host on port 443 now terminates TLS by default: the proxy decrypts it with a leaf signed by the warden CA (SAN = the host, serverAuth, 397 days) and sends the request to the target over plain HTTP with the original `Host`. Keep-alive, streamed bodies and chunked encoding work; other ports and unlisted hosts stay byte tunnels.
- A `status` fault on a decrypted host answers a real HTTP status over TLS.
- Each decrypted request is added to `results.jsonl` as a `net-request` line (host, method, path without query, status, ms); headers and bodies are never recorded.
