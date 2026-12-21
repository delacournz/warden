# warden-stream

Device stream publisher: H.264 from `warden-simd` over WebRTC, NDJSON signalling on stdio (`src/signal.rs` is the protocol). Stdout carries the protocol and nothing else.

- A socket source never resumes after the pre-connect IDR is dropped unless the caller relays each `keyframe-request` as the helper's `stream.keyframe`.
- The assembler emits a unit when the next one starts (+1 frame of latency; flush on the marker bit is a `warden-rtc` follow-up).
- The viewer side must use `ice::setting_engine` too.
